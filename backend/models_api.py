"""Models page API: weight download (HF snapshot), status, launch/stop,
delete weights."""
import fnmatch
import os
import subprocess
import sys
import threading

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import config, events, r2_mirror, runner_manager
from .auth import AUTHED
from .envmgr import env_status
from .registry import all_models, get_model

router = APIRouter(prefix="/api/models", tags=["models"], dependencies=[AUTHED])

_downloads: dict[str, dict] = {}  # model_id -> {status, progress, detail}
_dl_lock = threading.Lock()


def _sources(model: dict) -> list[dict]:
    sources = [{"repo_id": model["repo_id"], "revision": model.get("revision")}]
    if experts := model.get("distilled_experts"):
        # The distilled files replace both base DiTs; do not download another
        # ~114 GB of transformer weights, but retain their Diffusers configs.
        sources[0].update({
            "ignore": [
                "transformer/diffusion_pytorch_model*.safetensors",
                "transformer_2/diffusion_pytorch_model*.safetensors",
            ],
            "required": [
                "model_index.json", "scheduler/scheduler_config.json",
                "text_encoder/config.json", "text_encoder/model-00001-of-00003.safetensors",
                "text_encoder/model-00002-of-00003.safetensors",
                "text_encoder/model-00003-of-00003.safetensors",
                "text_encoder/model.safetensors.index.json",
                "tokenizer/spiece.model", "tokenizer/tokenizer.json", "tokenizer/tokenizer_config.json",
                "transformer/config.json", "transformer_2/config.json",
                "vae/config.json", "vae/diffusion_pytorch_model.safetensors",
            ],
        })
        sources.append({
            "repo_id": experts["repo_id"],
            "revision": experts.get("revision"),
            "files": [experts["high_noise_file"], experts["low_noise_file"]],
        })
    return sources


def _source_ready(source: dict) -> bool:
    snapshots = runner_manager.hub_cache_dir_for(source["repo_id"]) / "snapshots"
    if not snapshots.exists():
        return False
    revision = source.get("revision")
    dirs = [snapshots / revision] if revision else [p for p in snapshots.iterdir() if p.is_dir()]
    files = source.get("required", source.get("files", []))
    return any(all((d / f).is_file() for f in files) for d in dirs)


def _wanted(source: dict, filename: str) -> bool:
    files = source.get("files")
    return ((not files or any(fnmatch.fnmatch(filename, pattern) for pattern in files))
            and not any(fnmatch.fnmatch(filename, pattern) for pattern in source.get("ignore", [])))


def _weights_key(model: dict) -> str:
    return model.get("weights_id") or model["id"]


def _weights_status(model: dict) -> str:
    with _dl_lock:
        dl = _downloads.get(model["id"]) or _downloads.get(_weights_key(model))
    if dl and dl["status"] in ("downloading", "mirroring"):
        return dl["status"]
    if r2_mirror.local_weights_ready(_weights_key(model)):
        return "downloaded"
    if all(_source_ready(source) for source in _sources(model)):
        return "downloaded"
    return "none"


@router.get("")
def list_models():
    runner = runner_manager.runner_status()
    out = []
    for m in all_models():
        with _dl_lock:
            dl = _downloads.get(m["id"], {})
        out.append({
            **{k: m.get(k) for k in ("id", "name", "family", "kind", "repo_id", "defaults", "notes", "trainable", "dim_multiple", "video", "distilled_experts", "lora_defaults", "output_mime", "supports_reference_image", "precision")},
            "weights": _weights_status(m),
            "weights_source": "r2" if r2_mirror.local_weights_ready(_weights_key(m)) else None,
            "download": {k: dl.get(k) for k in ("progress", "detail", "status")} if dl else None,
            "env": env_status(m["id"])["status"] if not config.MOCK else "mock",
            "running": runner["model_id"] == m["id"] and runner["status"] in ("starting", "loading", "ready", "busy"),
            "runner_status": runner["status"] if runner["model_id"] == m["id"] else None,
        })
    return {"models": out, "mock": config.MOCK, "runner": runner, "r2_env_configured": r2_mirror.env_configured()}


class DownloadBody(BaseModel):
    hf_key: str | None = None  # decrypted client-side, transient


class R2MirrorBody(BaseModel):
    endpoint: str | None = None
    bucket: str | None = None
    access_key_id: str | None = None
    secret_access_key: str | None = None
    hf_key: str | None = None


_hf_transfer_lock = threading.Lock()
_hf_transfer_checked = False


def _enable_hf_transfer() -> None:
    """Enable Hugging Face's high-performance transfer backend (hf_xet on modern
    huggingface_hub, or hf_transfer on older builds). Never enables a backend
    unless its package actually imports."""
    global _hf_transfer_checked
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
    try:
        import huggingface_hub.constants as hf_const
    except Exception:
        return

    use_xet = hasattr(hf_const, "HF_XET_HIGH_PERFORMANCE")
    pkg_mod, pkg_pip = ("hf_xet", "hf-xet") if use_xet else ("hf_transfer", "hf-transfer")

    with _hf_transfer_lock:
        if not _hf_transfer_checked:
            _hf_transfer_checked = True
            try:
                __import__(pkg_mod)
            except ImportError:
                try:
                    subprocess.run(
                        [sys.executable, "-m", "pip", "install", "--quiet", pkg_pip],
                        check=True, capture_output=True, timeout=120,
                    )
                except Exception:
                    pass

    try:
        __import__(pkg_mod)
    except ImportError:
        # Never leave HF_HUB_ENABLE_HF_TRANSFER=1 set if hf_transfer isn't installed.
        if not use_xet:
            os.environ.pop("HF_HUB_ENABLE_HF_TRANSFER", None)
            hf_const.HF_HUB_ENABLE_HF_TRANSFER = False
        return

    if use_xet:
        hf_const.HF_XET_HIGH_PERFORMANCE = True
    else:
        os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "1"
        hf_const.HF_HUB_ENABLE_HF_TRANSFER = True


def _download_worker(model: dict, token: str | None) -> None:
    model_id = model["id"]
    try:
        _enable_hf_transfer()
        os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
        from huggingface_hub import snapshot_download
        events.publish({"type": "model_download", "model_id": model_id, "status": "downloading", "progress": 0})
        for source in _sources(model):
            snapshot_download(
                source["repo_id"],
                revision=source.get("revision"),
                allow_patterns=source.get("files"),
                ignore_patterns=source.get("ignore"),
                cache_dir=str(config.HF_CACHE_DIR / "hub"),
                token=token or None,
            )
        with _dl_lock:
            _downloads.pop(model_id, None)
        events.publish({"type": "model_download", "model_id": model_id, "status": "done", "progress": 100})
    except Exception as e:
        with _dl_lock:
            _downloads[model_id] = {"status": "error", "progress": 0, "detail": str(e)[:300]}
        events.publish({"type": "model_download", "model_id": model_id, "status": "error", "detail": str(e)[:300]})


def _cache_bytes_for_sources(sources: list[dict]) -> int:
    """Count on-disk bytes for HF sources, including in-progress blobs/*.incomplete."""
    total = 0
    seen_dirs: set[str] = set()
    for source in sources:
        cache_dir = runner_manager.hub_cache_dir_for(source["repo_id"])
        key = str(cache_dir)
        if key in seen_dirs:
            continue
        seen_dirs.add(key)
        blobs = cache_dir / "blobs"
        if blobs.is_dir():
            for f in blobs.iterdir():
                try:
                    if f.is_file() and not f.name.endswith(".lock"):
                        total += f.stat().st_size
                except OSError:
                    pass
            continue
        snapshots = cache_dir / "snapshots"
        if snapshots.is_dir():
            revision = source.get("revision")
            dirs = [snapshots / revision] if revision else [p for p in snapshots.iterdir() if p.is_dir()]
            for directory in dirs:
                if directory.is_dir():
                    for f in directory.rglob("*"):
                        try:
                            if f.is_file() and _wanted(source, f.relative_to(directory).as_posix()):
                                total += f.stat().st_size
                        except OSError:
                            pass
    return total


def _poll_progress(model: dict, token: str | None) -> None:
    """Live progress: watch blobs/ (including *.incomplete) vs. total repo size + MB/s."""
    import time
    model_id = model["id"]
    sources = _sources(model)
    total = None
    try:
        from huggingface_hub import HfApi
        total = 0
        for source in sources:
            info = HfApi(token=token).model_info(source["repo_id"], revision=source.get("revision"), files_metadata=True)
            total += sum(f.size or 0 for f in info.siblings if _wanted(source, f.rfilename))
        total = total or None
    except Exception:
        pass
    prev_size = _cache_bytes_for_sources(sources)
    prev_t = time.monotonic()
    while True:
        with _dl_lock:
            dl = _downloads.get(model_id)
            if not dl or dl["status"] != "downloading":
                return
        now = time.monotonic()
        size = _cache_bytes_for_sources(sources)
        dt = max(0.1, now - prev_t)
        rate_mb = max(0.0, (size - prev_size) / (1024 * 1024) / dt)
        prev_size, prev_t = size, now
        shown_size = min(size, total) if total else size
        progress = min(100, round(shown_size / total * 100, 1)) if total else None
        gb_done = shown_size / (1024 ** 3)
        if total:
            gb_tot = total / (1024 ** 3)
            detail = f"{gb_done:.1f} / {gb_tot:.1f} GB" + (f" · {rate_mb:.0f} MB/s" if rate_mb >= 1.0 else "")
        else:
            detail = f"{gb_done:.1f} GB" + (f" · {rate_mb:.0f} MB/s" if rate_mb >= 1.0 else "")
        with _dl_lock:
            if model_id in _downloads:
                _downloads[model_id]["progress"] = progress
                _downloads[model_id]["detail"] = detail
        events.publish({"type": "model_download", "model_id": model_id,
                        "status": "downloading", "progress": progress,
                        "bytes": shown_size, "total_bytes": total, "detail": detail})
        time.sleep(2)


@router.post("/{model_id}/download")
def download_weights(model_id: str, body: DownloadBody):
    model = get_model(model_id)
    with _dl_lock:
        if _downloads.get(model_id, {}).get("status") in ("downloading", "mirroring"):
            raise HTTPException(409, "Transfer already in progress")
        _downloads[model_id] = {"status": "downloading", "progress": 0, "detail": ""}
    threading.Thread(target=_download_worker, args=(model, body.hf_key), daemon=True).start()
    threading.Thread(target=_poll_progress, args=(model, body.hf_key), daemon=True).start()
    return {"ok": True}


def _r2_worker(model: dict, r2_cfg: dict[str, str], mode: str, hf_key: str | None = None) -> None:
    model_id = model["id"]
    active_status = "downloading" if mode == "install" else "mirroring"

    def on_progress(p: dict) -> None:
        with _dl_lock:
            if model_id in _downloads:
                _downloads[model_id]["progress"] = p["progress"]
                _downloads[model_id]["detail"] = p["stage"]
        events.publish({
            "type": "model_download",
            "model_id": model_id,
            "status": active_status,
            "progress": p["progress"],
            "bytes": p["bytes"],
            "total_bytes": p["total_bytes"],
            "detail": p["stage"],
        })

    try:
        events.publish({"type": "model_download", "model_id": model_id, "status": active_status, "progress": 0})
        if mode == "install":
            r2_mirror.install_model_from_r2(model, r2_cfg, on_progress=on_progress)
        else:
            r2_mirror.push_model_to_r2(model, r2_cfg, on_progress=on_progress, hf_key=hf_key)
        with _dl_lock:
            _downloads.pop(model_id, None)
        events.publish({"type": "model_download", "model_id": model_id, "status": "done", "progress": 100, "mode": mode})
    except Exception as e:
        msg = str(e)[:300]
        with _dl_lock:
            _downloads[model_id] = {"status": "error", "progress": 0, "detail": msg}
        events.publish({"type": "model_download", "model_id": model_id, "status": "error", "detail": msg, "mode": mode})


@router.post("/{model_id}/r2/install")
def r2_install(model_id: str, body: R2MirrorBody):
    model = get_model(model_id)
    try:
        r2_cfg = r2_mirror.resolve_r2_config(body.model_dump())
    except ValueError as e:
        raise HTTPException(400, str(e))
    with _dl_lock:
        if _downloads.get(model_id, {}).get("status") in ("downloading", "mirroring"):
            raise HTTPException(409, "Transfer already in progress")
        _downloads[model_id] = {"status": "downloading", "progress": 0, "detail": "Starting R2 install…"}
    threading.Thread(target=_r2_worker, args=(model, r2_cfg, "install"), daemon=True).start()
    return {"ok": True}


@router.post("/{model_id}/r2/mirror")
def r2_mirror_push(model_id: str, body: R2MirrorBody):
    model = get_model(model_id)
    try:
        r2_cfg = r2_mirror.resolve_r2_config(body.model_dump())
    except ValueError as e:
        raise HTTPException(400, str(e))
    with _dl_lock:
        if _downloads.get(model_id, {}).get("status") in ("downloading", "mirroring"):
            raise HTTPException(409, "Transfer already in progress")
        _downloads[model_id] = {"status": "mirroring", "progress": 0, "detail": "Starting R2 mirror…"}
    threading.Thread(target=_r2_worker, args=(model, r2_cfg, "mirror", body.hf_key), daemon=True).start()
    return {"ok": True}


@router.post("/{model_id}/launch")
async def launch(model_id: str, body: DownloadBody | None = None):
    get_model(model_id)
    try:
        await runner_manager.start_runner(model_id, body.hf_key if body else None)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return runner_manager.runner_status()


@router.post("/stop")
async def stop():
    await runner_manager.stop_runner()
    return runner_manager.runner_status()


@router.delete("/{model_id}/weights")
async def delete_weights(model_id: str):
    get_model(model_id)
    with _dl_lock:
        if _downloads.get(model_id, {}).get("status") in ("downloading", "mirroring"):
            raise HTTPException(409, "Stop the download before deleting its weights")
        try:
            removed = await runner_manager.delete_weights(model_id)
        except RuntimeError as e:
            raise HTTPException(409, str(e))
    return {"ok": True, "removed": removed}
