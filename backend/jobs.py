"""Generation queue: sequential jobs, SSE progress, moderation gate, outbox
hand-off. Prompts and reference media live only in memory for the life of a
job — the server never persists them in plaintext."""
import asyncio
import base64
import io
import math
import time
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response, StreamingResponse
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field

from . import config, events, moderation, runner_manager
from .auth import AUTHED, valid_token_str
from .registry import get_model
from .util import new_id, path_inside

router = APIRouter(prefix="/api", tags=["jobs"])

_queue: list[dict] = []
_history: list[dict] = []
_current: Optional[dict] = None
_worker_task: Optional[asyncio.Task] = None
_wakeup = asyncio.Event()
VIDEO_KINDS = {"img2video", "motion2video", "video2video"}
DRIVEN_VIDEO_KINDS = {"motion2video", "video2video"}


class LoraRef(BaseModel):
    file: str
    strength: float = Field(1.0, ge=-2.0, le=2.0)
    high_strength: Optional[float] = Field(None, ge=0.0, le=2.0)
    low_strength: Optional[float] = Field(None, ge=0.0, le=2.0)


class GenerateBody(BaseModel):
    model_id: str
    dataset_shot: bool = False
    hf_key: Optional[str] = None
    prompt: str = Field(..., max_length=8000)
    negative_prompt: str = Field("", max_length=8000)
    steps: int = Field(..., ge=1, le=200)
    cfg: float = Field(..., ge=0, le=30)
    width: int = Field(..., ge=64, le=2048)
    height: int = Field(..., ge=64, le=2048)
    seed: int = -1
    loras: list[LoraRef] = Field(default_factory=list)
    ref_image_b64: Optional[str] = None  # plaintext, transient, for edit/I2V models
    extra_images_b64: list[str] = Field(default_factory=list, max_length=9)
    ref_video_b64: Optional[str] = None  # plaintext, transient, for driven video models
    video_tier: Optional[str] = None
    video_aspect: Optional[str] = None
    num_frames: Optional[int] = Field(None, ge=1, le=193)
    fps: Optional[int] = Field(None, ge=1, le=60)


def _public_job(job: dict) -> dict:
    return {k: job[k] for k in
            ("id", "model_id", "status", "created", "prompt", "steps", "width", "height", "seed",
             "error", "result_id", "dataset_shot", "asset_id", "mime", "video_tier", "video_aspect", "num_frames", "fps", "progress")
            if k in job}


def _publish_job(job: dict) -> None:
    events.publish({"type": "job", "job": _public_job(job)})


@router.post("/generate", dependencies=[AUTHED])
async def submit(body: GenerateBody):
    model = get_model(body.model_id)
    kind = model["kind"]
    is_video = kind in VIDEO_KINDS
    is_driven = kind in DRIVEN_VIDEO_KINDS
    # Latent/patch constraints vary per model (Z-Image/Qwen need multiples of
    # 16). Auto-round instead of rejecting — e.g. FHD 1080 becomes 1072.
    mult = int(model.get("dim_multiple", 16))
    def _snap(v: int) -> int:  # nearest multiple, ties toward the smaller (1080 -> 1072)
        return max(64, min(2048, (2 * v + mult - 1) // (2 * mult) * mult))
    width, height = _snap(body.width), _snap(body.height)
    if kind == "edit" or is_video:
        if not body.ref_image_b64:
            raise HTTPException(400, "This model requires a reference image")
    if is_driven and not body.ref_video_b64:
        raise HTTPException(400, "This model requires a driving video")
    if body.ref_video_b64 and not is_driven:
        raise HTTPException(400, "This model does not accept a driving video")
    if is_driven and body.loras:
        raise HTTPException(400, "LoRAs are not supported by this video model")
    lora_defaults = model.get("lora_defaults", {})
    if kind == "img2video" and len(body.loras) > lora_defaults.get("max_stack", 4):
        raise HTTPException(400, f"Wan supports at most {lora_defaults.get('max_stack', 4)} stacked LoRAs")
    lora_files = []
    for lora in body.loras:
        p = config.LORAS_DIR / lora.file
        if not path_inside(config.LORAS_DIR, p) or not p.exists():
            raise HTTPException(400, f"Unknown LoRA: {lora.file}")
        if kind == "img2video":
            lora_files.append({
                "path": str(p),
                "high_strength": lora.high_strength if lora.high_strength is not None else lora_defaults.get("high_strength", 0.7),
                "low_strength": lora.low_strength if lora.low_strength is not None else lora_defaults.get("low_strength", 0.5),
            })
        else:
            lora_files.append({"path": str(p), "strength": lora.strength})
    if body.extra_images_b64 and (model["family"] != "qwen-image-2.1" or not body.ref_image_b64):
        raise HTTPException(400, "Additional references require a Qwen Image 2.1 source photo")
    references = []
    for encoded in ([body.ref_image_b64] if body.ref_image_b64 else []) + body.extra_images_b64:
        try:
            ref_bytes = base64.b64decode(encoded, validate=True)
        except (ValueError, TypeError):
            raise HTTPException(400, "Invalid reference image base64")
        if len(ref_bytes) > 32 * 1024 * 1024:
            raise HTTPException(413, "Reference image too large")
        if is_video or body.extra_images_b64:
            try:
                with Image.open(io.BytesIO(ref_bytes)) as image:
                    if image.format not in {"PNG", "JPEG", "WEBP"}:
                        raise HTTPException(400, "Reference image must be a valid PNG, JPEG, or WebP")
                    source_width, source_height = image.size
                    if source_width * source_height > 64_000_000:
                        raise HTTPException(413, "Reference image has too many pixels")
                    image.verify()
            except HTTPException:
                raise
            except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError):
                raise HTTPException(400, "Reference image must be a valid PNG, JPEG, or WebP")

        if moderation.is_enabled():
            verdict = await asyncio.to_thread(moderation.check_image, ref_bytes)
            if not verdict["allowed"]:
                raise HTTPException(422, "Reference image blocked by moderation")
        references.append(ref_bytes)
    video_bytes = None
    if body.ref_video_b64:
        max_video_bytes = int(model.get("video", {}).get("max_source_bytes", 64 * 1024 * 1024))
        if len(body.ref_video_b64) > (max_video_bytes * 4 // 3 + 8):
            raise HTTPException(413, "Driving video too large")
        try:
            video_bytes = base64.b64decode(body.ref_video_b64, validate=True)
        except (ValueError, TypeError):
            raise HTTPException(400, "Invalid driving video base64")
        if len(video_bytes) > max_video_bytes:
            raise HTTPException(413, "Driving video too large")
        if len(video_bytes) < 12 or video_bytes[4:8] != b"ftyp":
            raise HTTPException(400, "Driving video must be a valid MP4")

    defaults = model["defaults"]
    if is_video:
        tiers = model["video"]["tiers"]
        video_tier = body.video_tier or defaults["video_tier"]
        if video_tier not in tiers:
            raise HTTPException(400, f"video_tier must be one of: {', '.join(tiers)}")
        video_aspect = body.video_aspect or defaults.get("video_aspect", "source")
        if video_aspect not in ("source", "9:16"):
            raise HTTPException(400, "video_aspect must be source or 9:16")
        area = tiers[video_tier]
        if video_aspect == "9:16":
            unit = int(math.sqrt(area / (9 * 16))) // mult * mult
            width, height = 9 * unit, 16 * unit
        else:
            aspect = (height / width) if kind == "video2video" else (source_height / source_width)
            height = round(math.sqrt(area * aspect)) // mult * mult
            width = round(math.sqrt(area / aspect)) // mult * mult
        if min(width, height) < 64 or max(width, height) > 2048:
            raise HTTPException(400, "Source aspect ratio is too extreme for Wan video")

        fps = body.fps or defaults["fps"]
        num_frames = body.num_frames or defaults["num_frames"]
        if kind == "img2video":
            fps_options = model["video"]["fps_options"]
            seconds_options = model["video"]["seconds_options"]
            if fps not in fps_options:
                raise HTTPException(400, f"fps must be one of: {', '.join(map(str, fps_options))}")
            if num_frames not in {seconds * fps + 1 for seconds in seconds_options}:
                raise HTTPException(400, "num_frames must match a supported 3–8 second duration at the selected fps")
        else:
            fps = int(model["video"]["output_fps"])
            max_frames = int(model["video"]["max_frames"])
            frame_multiple = int(model["video"].get("frame_multiple", 1))
            if not 2 <= num_frames <= max_frames or (num_frames - 1) % frame_multiple:
                raise HTTPException(400, f"num_frames must be 2–{max_frames} on the model's frame grid")
    job = {
        "id": new_id(),
        "model_id": body.model_id,
        "dataset_shot": body.dataset_shot,
        "hf_key": body.hf_key,
        "status": "queued",
        "created": time.time(),
        "prompt": body.prompt,
        "negative_prompt": body.negative_prompt,
        "steps": defaults["steps"] if kind in ("img2video", "motion2video") else body.steps,
        "cfg": defaults["cfg"] if kind in ("img2video", "motion2video") else body.cfg,
        "width": width,
        "height": height,
        "seed": body.seed,
        "loras": lora_files,
        "ref_bytes": references[0] if references else None,
        "extra_images": references[1:],
        "video_bytes": video_bytes,
    }
    if is_video:
        job.update({
            "video_tier": video_tier,
            "video_aspect": video_aspect,
            "num_frames": num_frames,
            "fps": fps,
            "mime": model["output_mime"],
        })
    _queue.append(job)
    _publish_job(job)
    _ensure_worker()
    _wakeup.set()
    return {"job": _public_job(job), "position": len(_queue)}


def _ensure_worker() -> None:
    global _worker_task
    if _worker_task is None or _worker_task.done():
        _worker_task = asyncio.get_running_loop().create_task(_worker())


async def _worker() -> None:
    global _current
    last_model = None
    while True:
        if not _queue:
            _wakeup.clear()
            keep_warm = int(last_model.get("keep_warm_seconds", 0)) if last_model else 0
            try:
                await asyncio.wait_for(_wakeup.wait(), timeout=keep_warm or 300)
            except asyncio.TimeoutError:
                if keep_warm:
                    await runner_manager.stop_runner()
                    if _queue:
                        continue
                return  # idle; a new submit re-creates the worker
            continue
        job = _queue.pop(0)
        _current = job
        job["status"] = "starting"
        _publish_job(job)
        model = get_model(job["model_id"])
        last_model = model
        try:
            await runner_manager.start_runner(job["model_id"], job.pop("hf_key", None))
            if job.get("cancel_requested"):
                job["status"] = "cancelled"
                _finish(job)
                continue
            job["status"] = "running"
            _publish_job(job)

            def on_step(ev: dict) -> None:
                progress = {key: ev.get(key) for key in ("step", "total", "stage", "preview_kind")}
                # Keep only the latest live frame in memory for view/SSE reconnects.
                progress["preview_b64"] = ev.get("preview_b64") or job.get("progress", {}).get("preview_b64")
                job["progress"] = progress
                events.publish({"type": "step", "job_id": job["id"],
                                "width": job["width"], "height": job["height"], **progress,
                                "preview_b64": ev.get("preview_b64")})

            params = {
                "prompt": job["prompt"],
                "negative_prompt": job["negative_prompt"],
                "steps": job["steps"],
                "cfg": job["cfg"],
                "width": job["width"],
                "height": job["height"],
                "seed": job["seed"],
                "loras": job["loras"],
            }
            if job["ref_bytes"]:
                params["ref_image_b64"] = base64.b64encode(job["ref_bytes"]).decode()
            if job.get("extra_images"):
                params["extra_images_b64"] = [base64.b64encode(img).decode() for img in job["extra_images"]]
            if job["video_bytes"]:
                params["ref_video_b64"] = base64.b64encode(job["video_bytes"]).decode()
            if model["kind"] in VIDEO_KINDS:
                params.update({"num_frames": job["num_frames"], "fps": job["fps"],
                               "video_tier": job["video_tier"], "video_aspect": job["video_aspect"]})
            try:
                final = await runner_manager.generate(params, on_step)
            finally:
                del params
            if job.get("cancel_requested"):
                final = {"type": "cancelled"}

            if final.get("type") == "done":
                mime = final.get("mime", "image/png")
                if mime not in ("image/png", "video/mp4"):
                    raise RuntimeError(f"Runner returned unsupported media type: {mime}")
                media = base64.b64decode(final.get("media_b64") or final["image_b64"], validate=True)
                job["seed"] = final.get("seed", job["seed"])
                if mime == "video/mp4":
                    for key in ("width", "height", "fps", "num_frames"):
                        if final.get(key) is not None:
                            job[key] = int(final[key])
                if moderation.is_enabled():
                    moderation_bytes = media
                    if mime == "video/mp4":
                        preview = final.get("moderation_b64")
                        if not preview:
                            raise RuntimeError("Video runner did not provide frames for moderation")
                        moderation_bytes = base64.b64decode(preview, validate=True)
                    verdict = await asyncio.to_thread(moderation.check_image, moderation_bytes)
                    if not verdict["allowed"]:
                        job["status"] = "blocked"
                        job["error"] = "Output blocked by moderation filter"
                        _finish(job)
                        continue
                result_id = new_id()
                meta = {
                    "job_id": job["id"], "model_id": job["model_id"],
                    "prompt": job["prompt"], "seed": job["seed"],
                    "steps": job["steps"], "cfg": job["cfg"],
                    "width": job["width"], "height": job["height"], "mime": mime,
                }
                if job.get("dataset_shot") and mime == "image/png":
                    with Image.open(io.BytesIO(media)) as generated:
                        meta["width"], meta["height"] = generated.size
                    meta.update(
                        negative_prompt=job["negative_prompt"],
                        loras=[{"file": Path(lora["path"]).name, "strength": lora["strength"]}
                               for lora in job["loras"]],
                    )
                if mime == "video/mp4":
                    meta.update({"fps": job["fps"], "num_frames": job["num_frames"],
                                 "video_tier": job["video_tier"],
                                 "video_aspect": job["video_aspect"]})
                    if model.get("distilled_experts"):
                        meta.update({
                            "distilled_profile": model["distilled_experts"]["name"],
                            "lora_strengths": [
                                {"high": lora["high_strength"], "low": lora["low_strength"]}
                                for lora in job["loras"]
                            ],
                        })
                runner_manager.outbox_put(result_id, media, meta, mime)
                job["status"] = "done"
                job["result_id"] = result_id
                job["mime"] = mime
            elif final.get("type") == "cancelled":
                job["status"] = "cancelled"
            else:
                job["status"] = "error"
                error = str(final.get("error", "unknown runner error"))
                if final.get("error_code") == "cuda_oom":
                    if model["kind"] not in VIDEO_KINDS:
                        error = f"CUDA out of memory. Try a smaller output or fewer reference images. {error}"
                    else:
                        error = f"CUDA out of memory. The video runner was reset; close other GPU workloads or use 480p. {error}"
                job["error"] = error[:500]
        except Exception as e:
            job["status"] = "error"
            job["error"] = str(e)[:500]
        finally:
            if model.get("release_vram_after_generate") or job["status"] == "error":
                try:
                    await runner_manager.stop_runner()
                except Exception:
                    pass  # the job result must still settle if teardown has already killed the process
        _finish(job)


def _finish(job: dict) -> None:
    global _current
    job.pop("hf_key", None)
    job.pop("ref_bytes", None)
    job.pop("extra_images", None)
    job.pop("video_bytes", None)
    job.pop("progress", None)
    job.pop("cancel_requested", None)
    if _current is job:
        _current = None
    _history.insert(0, job)
    del _history[50:]
    _publish_job(job)


class AttachAssetBody(BaseModel):
    asset_id: str


@router.post("/jobs/{job_id}/asset", dependencies=[AUTHED])
def attach_asset(job_id: str, body: AttachAssetBody):
    """Client calls this after encrypting+saving a result, linking the job's
    history entry to the stored asset so the queue can show it."""
    for j in _history:
        if j["id"] == job_id:
            j["asset_id"] = body.asset_id
            _publish_job(j)
            return {"ok": True}
    raise HTTPException(404, "Job not in history")


@router.delete("/jobs/{job_id}/history", dependencies=[AUTHED])
def delete_history_entry(job_id: str):
    before = len(_history)
    _history[:] = [j for j in _history if j["id"] != job_id]
    if len(_history) == before:
        raise HTTPException(404, "Job not in history")
    return {"ok": True}


@router.post("/queue/clear", dependencies=[AUTHED])
def clear_history():
    """Clears finished/errored history records. Saved assets are untouched."""
    removed = len(_history)
    _history.clear()
    return {"ok": True, "removed": removed}


@router.get("/queue", dependencies=[AUTHED])
def get_queue():
    return {
        "current": _public_job(_current) if _current else None,
        "queued": [_public_job(j) for j in _queue],
        "history": [_public_job(j) for j in _history[:20]],
    }


@router.get("/jobs/{job_id}/status", dependencies=[AUTHED])
def job_status(job_id: str):
    for job in [_current, *_queue, *_history]:
        if job and job["id"] == job_id:
            return {key: job[key] for key in ("status", "error", "result_id") if key in job} | {
                "progress": {k: v for k, v in job.get("progress", {}).items() if k in ("step", "total")}
            }
    raise HTTPException(404, "Job is no longer in queue history")


@router.post("/jobs/{job_id}/cancel", dependencies=[AUTHED])
async def cancel_job(job_id: str):
    for job in list(_queue):
        if job["id"] == job_id:
            _queue.remove(job)
            job["status"] = "cancelled"
            _finish(job)
            return {"ok": True}
    if _current and _current["id"] == job_id:
        _current["cancel_requested"] = True
        await runner_manager.cancel_generation()
        return {"ok": True}
    raise HTTPException(404, "Job not queued or running")


@router.get("/results/{result_id}", dependencies=[AUTHED])
def fetch_result(result_id: str):
    entry = runner_manager.outbox_get(result_id)
    if not entry:
        raise HTTPException(404, "Result expired or already collected")
    import json as _json
    return Response(
        content=entry["bytes"],
        media_type=entry.get("mime", "image/png"),
        headers={"X-Pleo-Meta-Plain": base64.b64encode(_json.dumps(entry["meta"]).encode()).decode()},
    )


@router.delete("/results/{result_id}", dependencies=[AUTHED])
def discard_result(result_id: str):
    runner_manager.outbox_discard(result_id)
    return {"ok": True}


class ModerateBody(BaseModel):
    image_b64: str


@router.post("/moderate", dependencies=[AUTHED])
async def moderate_image(body: ModerateBody):
    """Transient pre-encryption check for reference images. Nothing persisted."""
    if not moderation.is_enabled():
        return {"enabled": False, "allowed": True}
    try:
        image = base64.b64decode(body.image_b64)
    except Exception:
        raise HTTPException(400, "Invalid base64")
    verdict = await asyncio.to_thread(moderation.check_image, image)
    return {"enabled": True, **verdict}


@router.get("/events")
async def sse(token: str = Query(...)):
    # EventSource cannot set an Authorization header, so the session token
    # arrives as a query parameter and is checked the same way.
    if not valid_token_str(token):
        raise HTTPException(401, "Not authenticated")
    return StreamingResponse(events.subscribe(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
