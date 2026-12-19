"""SeedVR2 image & video upscaler API.

Runs numz/ComfyUI-SeedVR2_VideoUpscaler's standalone inference_cli.py inside its
own isolated venv (`data/envs/upscaler`). Inputs and outputs stay transient in
/tmp and are wiped immediately; finished results hand off through Pleo's
in-memory outbox so the browser encrypts and saves them to the Library.
"""
from __future__ import annotations

import asyncio
import io
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from PIL import Image
from pydantic import BaseModel

from . import config, events, runner_manager
from .auth import AUTHED
from .envmgr import env_status, python_path
from .proc import runner_env
from .util import new_id

router = APIRouter(prefix="/api/upscale", tags=["upscale"], dependencies=[AUTHED])

SEEDVR2_DIR = config.DATA_DIR / "seedvr2"
SEEDVR2_MODELS_DIR = config.MODELS_DIR / "seedvr2"
SEEDVR2_REPO = "https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler.git"
SEEDVR2_REF = "f7362118d67db1045f4374428a0f5c814c7d0b7a"
SEEDVR2_HF_REPO = "numz/SeedVR2_comfyUI"
SEEDVR2_VAE_FILE = "ema_vae_fp16.safetensors"
SEEDVR2_VAE_SIZE = 501324814

UPSCALER_MODELS = [
    {
        "file": "seedvr2_ema_7b_sharp_fp16.safetensors",
        "label": "SeedVR2 7B Sharp · FP16 (Best detail)",
        "size": 16479334424,
        "recommended": True,
    },
    {
        "file": "seedvr2_ema_7b_fp16.safetensors",
        "label": "SeedVR2 7B Standard · FP16 (Natural)",
        "size": 16479334424,
    },
    {
        "file": "seedvr2_ema_7b_fp8_e4m3fn.safetensors",
        "label": "SeedVR2 7B · FP8 (Lighter / faster)",
        "size": 8239729704,
    },
    {
        "file": "seedvr2_ema_3b_fp16.safetensors",
        "label": "SeedVR2 3B · FP16 (Fastest)",
        "size": 6783018808,
    },
]
_MODEL_MAP = {m["file"]: m for m in UPSCALER_MODELS}
_VALID_COLORS = {"lab", "wavelet", "none"}
_VALID_BATCHES = {1, 5, 9, 13, 17}

_runtime = {"status": "idle", "detail": ""}
_runtime_lock = threading.Lock()

_dl = {"status": "idle", "file": None, "progress": 0, "detail": ""}
_dl_lock = threading.Lock()

_job: Optional[dict] = None
_proc: Optional[subprocess.Popen] = None
_cancel_flag = False
_job_lock = asyncio.Lock()


def _runtime_present() -> bool:
    return (SEEDVR2_DIR / "inference_cli.py").is_file()


def _model_ready(filename: str) -> bool:
    m = _MODEL_MAP.get(filename)
    if not m:
        return False
    p = SEEDVR2_MODELS_DIR / filename
    vae = SEEDVR2_MODELS_DIR / SEEDVR2_VAE_FILE
    return p.is_file() and p.stat().st_size > 0 and vae.is_file() and vae.stat().st_size > 0


def _public_job() -> Optional[dict]:
    if not _job:
        return None
    return {k: v for k, v in _job.items() if not k.startswith("_")}


def _publish_job() -> None:
    events.publish({"type": "upscale", "job": _public_job()})


@router.get("/status")
def upscale_status():
    with _runtime_lock:
        rt = dict(_runtime)
    rt["present"] = True if config.MOCK else _runtime_present()
    if rt["status"] == "idle" and rt["present"]:
        rt["status"] = "ready"

    with _dl_lock:
        dl = dict(_dl)

    models_out = []
    for m in UPSCALER_MODELS:
        p = SEEDVR2_MODELS_DIR / m["file"]
        models_out.append({
            **m,
            "ready": True if config.MOCK else _model_ready(m["file"]),
            "present": p.is_file(),
        })

    return {
        "mock": config.MOCK,
        "env": "mock" if config.MOCK else env_status("upscaler")["status"],
        "runtime": rt,
        "vae_ready": True if config.MOCK else (SEEDVR2_MODELS_DIR / SEEDVR2_VAE_FILE).is_file(),
        "models": models_out,
        "download": dl,
        "job": _public_job(),
    }


@router.post("/runtime/install")
def install_runtime():
    with _runtime_lock:
        if _runtime["status"] in ("cloning", "installing"):
            raise HTTPException(409, "SeedVR2 runtime install already in progress")
        if config.MOCK:
            _runtime.update(status="ready", detail="mock mode — simulated install")
            events.publish({"type": "upscale_runtime", **_runtime, "present": True})
            return {"ok": True, "mock": True}
        if env_status("upscaler")["status"] != "ready":
            raise HTTPException(409, "Create the SeedVR2 environment first")
        _runtime.update(status="cloning", detail="Cloning SeedVR2 runtime…")
    threading.Thread(target=_runtime_worker, daemon=True).start()
    return {"ok": True}


def _runtime_worker() -> None:
    def pub():
        with _runtime_lock:
            payload = dict(_runtime)
        events.publish({"type": "upscale_runtime", **payload, "present": _runtime_present()})

    try:
        SEEDVR2_DIR.parent.mkdir(parents=True, exist_ok=True)
        if not _runtime_present():
            if SEEDVR2_DIR.exists():
                shutil.rmtree(SEEDVR2_DIR)
            r = subprocess.run(
                ["git", "clone", SEEDVR2_REPO, str(SEEDVR2_DIR)],
                capture_output=True, text=True, timeout=600,
            )
            if r.returncode != 0:
                raise RuntimeError(f"git clone failed: {r.stderr[-300:]}")
        r2 = subprocess.run(
            ["git", "-C", str(SEEDVR2_DIR), "checkout", SEEDVR2_REF],
            capture_output=True, text=True, timeout=120,
        )
        if r2.returncode != 0:
            raise RuntimeError(f"git checkout failed: {r2.stderr[-300:]}")
        with _runtime_lock:
            _runtime.update(status="ready", detail="")
        pub()
    except Exception as e:
        with _runtime_lock:
            _runtime.update(status="error", detail=str(e)[:300])
        pub()


class UpscaleDownloadBody(BaseModel):
    model: str
    hf_key: Optional[str] = None


@router.post("/models/download")
def download_upscale_model(body: UpscaleDownloadBody):
    if body.model not in _MODEL_MAP:
        raise HTTPException(400, f"Unknown SeedVR2 model: {body.model}")
    if config.MOCK:
        return {"ok": True, "mock": True}
    with _dl_lock:
        if _dl["status"] == "downloading":
            raise HTTPException(409, "A SeedVR2 model download is already in progress")
        _dl.update(status="downloading", file=body.model, progress=0, detail="Starting download…")
    threading.Thread(target=_download_model_worker, args=(body.model, body.hf_key), daemon=True).start()
    return {"ok": True}


def _download_model_worker(filename: str, hf_key: Optional[str]) -> None:
    def pub(status: str, progress: float, detail: str):
        with _dl_lock:
            _dl.update(status=status, file=filename, progress=progress, detail=detail)
        events.publish({
            "type": "upscale_download",
            "file": filename,
            "status": status,
            "progress": progress,
            "detail": detail,
        })

    try:
        from .models_api import _enable_hf_transfer
        _enable_hf_transfer()
        os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
        from huggingface_hub import hf_hub_download

        SEEDVR2_MODELS_DIR.mkdir(parents=True, exist_ok=True)
        targets = [
            (SEEDVR2_VAE_FILE, SEEDVR2_VAE_SIZE, "Downloading SeedVR2 VAE (501 MB)…"),
            (filename, _MODEL_MAP[filename]["size"], f"Downloading {filename}…"),
        ]
        done_files = 0
        for fname, expected, label in targets:
            dest = SEEDVR2_MODELS_DIR / fname
            if dest.is_file() and dest.stat().st_size == expected:
                done_files += 1
                continue
            pub("downloading", round(done_files / len(targets) * 100), label)
            cached = Path(hf_hub_download(
                SEEDVR2_HF_REPO, fname,
                cache_dir=str(config.HF_CACHE_DIR / "hub"),
                token=hf_key or None,
            ))
            tmp = dest.with_name(dest.name + ".tmp")
            try:
                shutil.copy2(cached, tmp)
                os.replace(tmp, dest)
            except Exception:
                tmp.unlink(missing_ok=True)
                raise
            done_files += 1
        pub("done", 100, "Ready")
        with _dl_lock:
            _dl.update(status="idle", file=None, progress=100, detail="")
    except Exception as e:
        pub("error", 0, str(e)[:300])


@router.delete("/models/{filename}")
def delete_upscale_model(filename: str):
    if filename not in _MODEL_MAP:
        raise HTTPException(400, f"Unknown SeedVR2 model: {filename}")
    with _dl_lock:
        if _dl["status"] == "downloading" and _dl["file"] == filename:
            raise HTTPException(409, "Download in progress")
    p = SEEDVR2_MODELS_DIR / filename
    removed = False
    if p.is_file():
        p.unlink()
        removed = True
    return {"ok": True, "removed": removed}


@router.post("/run")
async def run_upscale(request: Request):
    global _job, _cancel_flag
    mime = (request.headers.get("x-pleo-mime") or "image/png").strip().lower()
    if mime not in ("image/png", "image/jpeg", "image/webp", "video/mp4"):
        raise HTTPException(400, "Unsupported media type (expected PNG, JPEG, WebP, or MP4)")
    is_video = mime == "video/mp4"
    model_file = (request.headers.get("x-pleo-model") or UPSCALER_MODELS[0]["file"]).strip()
    if model_file not in _MODEL_MAP:
        raise HTTPException(400, f"Unknown SeedVR2 model: {model_file}")
    try:
        resolution = int(request.headers.get("x-pleo-resolution") or "1440")
        seed = int(request.headers.get("x-pleo-seed") or "42")
        batch_size = int(request.headers.get("x-pleo-batch") or ("5" if is_video else "1"))
    except ValueError:
        raise HTTPException(400, "Invalid numeric parameter")
    if resolution < 512 or resolution > 2160:
        raise HTTPException(400, "Resolution must be between 512 and 2160")
    color = (request.headers.get("x-pleo-color") or "lab").strip().lower()
    if color not in _VALID_COLORS:
        raise HTTPException(400, "color_correction must be lab, wavelet, or none")
    if is_video and batch_size not in _VALID_BATCHES:
        raise HTTPException(400, "Video batch_size must be one of 1, 5, 9, 13, 17")
    hf_key = (request.headers.get("x-pleo-hf-key") or "").strip() or None

    if not config.MOCK:
        if env_status("upscaler")["status"] != "ready":
            raise HTTPException(409, "Create the SeedVR2 environment first")
        if not _runtime_present():
            raise HTTPException(409, "Install the SeedVR2 runtime first")
        if not _model_ready(model_file):
            raise HTTPException(409, f"Download {model_file} first")

    max_bytes = config.MAX_VIDEO_ASSET_BYTES if is_video else config.MAX_IMAGE_ASSET_BYTES
    chunks = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > max_bytes:
            raise HTTPException(413, "Input media exceeds size limit")
        chunks.append(chunk)
    raw = b"".join(chunks)
    if not raw:
        raise HTTPException(400, "Empty request body")

    async with _job_lock:
        if _job and _job["status"] in ("starting", "running"):
            raise HTTPException(409, "An upscale job is already running")
        _cancel_flag = False
        job_id = new_id()
        _job = {
            "id": job_id,
            "status": "starting",
            "stage": "Preparing SeedVR2…",
            "kind": "video" if is_video else "image",
            "model": model_file,
            "resolution": resolution,
            "color_correction": color,
            "seed": seed,
            "batch_size": batch_size if is_video else 1,
            "created": time.time(),
            "result_id": None,
            "mime": "video/mp4" if is_video else "image/png",
            "width": None,
            "height": None,
            "error": None,
        }
        _publish_job()

    asyncio.get_running_loop().create_task(
        _upscale_task(job_id, raw, mime, model_file, resolution, color, seed, batch_size, hf_key)
    )
    return {"ok": True, "job": _public_job()}


async def _upscale_task(
    job_id: str,
    raw: bytes,
    mime: str,
    model_file: str,
    resolution: int,
    color: str,
    seed: int,
    batch_size: int,
    hf_key: Optional[str],
) -> None:
    global _proc
    is_video = mime == "video/mp4"
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"pleo-upscale-{job_id}-"))
    try:
        # Free VRAM from any active Qwen/Wan runner before starting SeedVR2.
        await runner_manager.stop_runner()

        if _job:
            _job["status"] = "running"
            _job["stage"] = f"Upscaling with {model_file} → {resolution}p…"
            _publish_job()

        if config.MOCK:
            out_bytes, out_mime, out_w, out_h = await asyncio.to_thread(
                _mock_upscale, raw, is_video, resolution
            )
        else:
            ext = {"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4"}[mime]
            in_path = tmp_dir / f"input{ext}"
            out_ext = ".mp4" if is_video else ".png"
            out_path = tmp_dir / f"output{out_ext}"
            in_path.write_bytes(raw)
            out_bytes, out_mime, out_w, out_h = await _run_real_seedvr2(
                in_path, out_path, is_video, model_file, resolution, color, seed, batch_size, hf_key
            )

        if _cancel_flag:
            if _job and _job["id"] == job_id:
                _job["status"] = "cancelled"
                _job["stage"] = "Cancelled"
                _publish_job()
            return

        result_id = new_id()
        meta = {
            "source": "seedvr2",
            "model": model_file,
            "resolution": resolution,
            "color_correction": color,
            "seed": seed,
            "width": out_w,
            "height": out_h,
            "mime": out_mime,
        }
        runner_manager.outbox_put(result_id, out_bytes, meta, mime=out_mime)
        if _job and _job["id"] == job_id:
            _job.update({
                "status": "done",
                "stage": "Done",
                "result_id": result_id,
                "mime": out_mime,
                "width": out_w,
                "height": out_h,
            })
            _publish_job()
    except Exception as e:
        if _job and _job["id"] == job_id:
            _job["status"] = "cancelled" if _cancel_flag else "error"
            _job["error"] = None if _cancel_flag else str(e)[:400]
            _job["stage"] = "Cancelled" if _cancel_flag else "Failed"
            _publish_job()
    finally:
        _proc = None
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _mock_upscale(raw: bytes, is_video: bool, resolution: int) -> tuple[bytes, str, Optional[int], Optional[int]]:
    time.sleep(0.8)
    if is_video:
        return raw, "video/mp4", None, None
    with Image.open(io.BytesIO(raw)) as img:
        w, h = img.size
        short = min(w, h)
        scale = max(1.0, resolution / short)
        nw, nh = min(4096, round(w * scale)), min(4096, round(h * scale))
        up = img.convert("RGB").resize((nw, nh), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        up.save(buf, format="PNG")
        return buf.getvalue(), "image/png", nw, nh


async def _run_real_seedvr2(
    in_path: Path,
    out_path: Path,
    is_video: bool,
    model_file: str,
    resolution: int,
    color: str,
    seed: int,
    batch_size: int,
    hf_key: Optional[str],
) -> tuple[bytes, str, Optional[int], Optional[int]]:
    global _proc
    cmd = [
        str(python_path("upscaler")),
        str(config.ROOT / "runners" / "seedvr2_runner.py"),
        "--runtime-dir", str(SEEDVR2_DIR),
        "--model-dir", str(SEEDVR2_MODELS_DIR),
        "--dit-model", model_file,
        "--input", str(in_path),
        "--output", str(out_path),
        "--kind", "video" if is_video else "image",
        "--resolution", str(resolution),
        "--color-correction", color,
        "--seed", str(seed),
        "--batch-size", str(batch_size if is_video else 1),
    ]
    env = runner_env(hf_key)
    env["HF_XET_HIGH_PERFORMANCE"] = "1"

    def run_sync() -> list[str]:
        global _proc
        proc = subprocess.Popen(
            cmd, cwd=str(config.ROOT), env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
        )
        _proc = proc
        tail: list[str] = []
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            tail.append(line)
            if len(tail) > 40:
                tail.pop(0)
            if _job:
                _job["stage"] = line[-160:]
                _publish_job()
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError(tail[-1] if tail else f"SeedVR2 exited with code {rc}")
        return tail

    await asyncio.to_thread(run_sync)
    if not out_path.is_file():
        raise RuntimeError("SeedVR2 finished without writing output")
    data = out_path.read_bytes()
    if is_video:
        return data, "video/mp4", None, None
    with Image.open(io.BytesIO(data)) as img:
        w, h = img.size
    return data, "image/png", w, h


@router.post("/cancel")
async def cancel_upscale():
    global _cancel_flag
    _cancel_flag = True
    proc = _proc
    if proc is not None and proc.poll() is None:
        proc.terminate()
    return {"ok": True}


async def shutdown() -> None:
    proc = _proc
    if proc is not None and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
