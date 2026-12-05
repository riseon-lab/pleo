"""Data Studio: datasets of images + caption sidecars (.txt next to each
image — the convention LoRA trainers consume directly).

NOTE ON ENCRYPTION: unlike assets, dataset images are stored in PLAINTEXT on
the pod volume — the trainer needs raw pixels and never holds the user's key.
The UI states this tradeoff explicitly instead of pretending otherwise.
"""
import asyncio
import hashlib
import io
import re
import shutil
import tempfile
import threading
import time
from pathlib import Path
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, ValidationError
from starlette.datastructures import UploadFile
from PIL import Image, UnidentifiedImageError

from . import captioner_manager, config, events, moderation
from .auth import AUTHED
from .util import atomic_write_json, new_id, path_inside, read_json, safe_filename

router = APIRouter(prefix="/api/datasets", tags=["datasets"], dependencies=[AUTHED])

DATASETS_DIR = config.DATA_DIR / "datasets"
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
MAX_IMAGE_BYTES = 32 * 1024 * 1024

_autocaption_tasks: dict[str, dict] = {}  # dataset_id -> {"cancel": bool}


def ds_dir(ds_id: str) -> Path:
    d = DATASETS_DIR / ds_id
    if not path_inside(DATASETS_DIR, d):
        raise HTTPException(400, "Bad dataset id")
    return d


def _meta(ds_id: str) -> dict:
    meta = read_json(ds_dir(ds_id) / "meta.json")
    if not meta:
        raise HTTPException(404, "No such dataset")
    return meta


def _save_meta(meta: dict) -> None:
    atomic_write_json(ds_dir(meta["id"]) / "meta.json", meta)


def images_dir(ds_id: str) -> Path:
    return ds_dir(ds_id) / "images"


def _items(ds_id: str) -> list[dict]:
    out = []
    d = images_dir(ds_id)
    if not d.exists():
        return out
    for f in sorted(d.iterdir()):
        if f.suffix.lower() not in IMAGE_EXTS:
            continue
        cap = f.with_suffix(".txt")
        out.append({
            "file": f.name,
            "size": f.stat().st_size,
            "caption": cap.read_text() if cap.exists() else "",
            **({"generation": read_json(f.with_suffix(".json"))} if f.with_suffix(".json").exists() else {}),
        })
    return out


def _summary(meta: dict) -> dict:
    items = _items(meta["id"])
    return {**meta, "count": len(items), "captioned": sum(1 for i in items if i["caption"].strip())}


class CreateBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)


class CaptionBody(BaseModel):
    file: str
    caption: str = Field("", max_length=4000)


class TriggerBody(BaseModel):
    trigger_word: str = Field("", max_length=80)


class AutoCaptionBody(BaseModel):
    overwrite: bool = False


class HFPullBody(BaseModel):
    repo_id: str
    api_key: str | None = None


@router.get("")
def list_datasets():
    DATASETS_DIR.mkdir(parents=True, exist_ok=True)
    out = []
    for d in sorted(DATASETS_DIR.iterdir()):
        if d.name.startswith("."):
            continue
        meta = read_json(d / "meta.json")
        if meta:
            out.append(_summary(meta))
    return {"datasets": out}


@router.post("")
def create_dataset(body: CreateBody):
    ds_id = new_id(8)
    d = DATASETS_DIR / ds_id
    (d / "images").mkdir(parents=True)
    meta = {"id": ds_id, "name": body.name.strip(), "created": time.time(), "trigger_word": ""}
    atomic_write_json(d / "meta.json", meta)
    return _summary(meta)


class ShotLora(BaseModel):
    file: str = Field(min_length=1, max_length=255)
    strength: float = Field(ge=-2.0, le=2.0)


class GeneratedShot(BaseModel):
    number: int = Field(ge=1, le=20)
    title: str = Field(max_length=120)
    job_id: str = Field(min_length=1, max_length=100)
    model_id: str = Field(max_length=120)
    prompt: str = Field(max_length=8000)
    caption: str = Field(min_length=1, max_length=4000)
    width: int = Field(ge=64, le=2048)
    height: int = Field(ge=64, le=2048)
    steps: int
    cfg: float
    seed: int
    negative_prompt: str = Field("", max_length=8000)
    loras: list[ShotLora] = Field(default_factory=list)


class CaptionTraits(BaseModel):
    eye_colour: str = Field("", max_length=80)
    hair: str = Field("", max_length=120)


class GeneratedDataset(CreateBody):
    reference: str | None = Field(None, max_length=300)
    caption_traits: CaptionTraits = Field(default_factory=CaptionTraits)
    shots: list[GeneratedShot] = Field(min_length=1, max_length=20)


def _upload_dir(batch_id: UUID) -> Path:
    return DATASETS_DIR / f".uploads-{batch_id}"


@router.put("/generated/{batch_id}/image")
async def stage_generated_image(batch_id: UUID, request: Request):
    if ds_dir(f"character-{batch_id}").is_dir():
        return {"saved": True}
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > MAX_IMAGE_BYTES:
            raise HTTPException(413, "Shot exceeds the 32 MB image limit")
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.format != "PNG" or max(image.size) > 2048 or min(image.size) < 64:
                raise HTTPException(400, "Expected a generated PNG between 64 and 2048 pixels per side")
            image.verify()
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
        raise HTTPException(400, "Invalid output PNG")
    # Failed saves can be retried from the browser draft after this cache expires.
    cutoff = time.time() - 86400
    for cached in DATASETS_DIR.glob(".uploads-*"):
        if cached != _upload_dir(batch_id) and cached.is_dir():
            try:
                if cached.stat().st_mtime < cutoff:
                    shutil.rmtree(cached, ignore_errors=True)
            except FileNotFoundError:
                pass
    folder = _upload_dir(batch_id)
    digest = hashlib.sha256(data).hexdigest()
    target = folder / digest
    if not target.is_file():
        await _check_image_moderation(bytes(data))
        folder.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=folder, delete=False) as temp:
            temp.write(data)
        Path(temp.name).replace(target)
    return {"image": digest}


class StagedDataset(GeneratedDataset):
    images: list[str] = Field(min_length=1, max_length=20)


def _write_generated_sidecars(path, shot, traits):
    path.with_suffix(".txt").write_text(_with_traits(shot.caption.strip(), traits))
    atomic_write_json(path.with_suffix(".json"), shot.model_dump(exclude={"caption"}))


def _publish_generated(stage, dest, ds_id, batch):
    meta = {"id": ds_id, "name": batch.name.strip(), "created": time.time(),
            "trigger_word": "", "reference": batch.reference, "caption_traits": batch.caption_traits.model_dump()}
    atomic_write_json(stage / "meta.json", meta)
    try:
        stage.rename(dest)
    except OSError:
        if not dest.is_dir():
            raise
    return _summary(_meta(ds_id))


@router.post("/generated/{batch_id}/finish")
def finish_generated(batch_id: UUID, batch: StagedDataset):
    ds_id = f"character-{batch_id}"
    dest = ds_dir(ds_id)
    if dest.is_dir():
        return _summary(_meta(ds_id))
    if (len(batch.images) != len(batch.shots) or len({s.number for s in batch.shots}) != len(batch.images)
            or len({s.job_id for s in batch.shots}) != len(batch.images)):
        raise HTTPException(400, "Expected one output per selected shot")
    folder = _upload_dir(batch_id)
    DATASETS_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=DATASETS_DIR, prefix=".import-") as temp:
        stage = Path(temp) / ds_id
        images = stage / "images"
        images.mkdir(parents=True)
        for shot, digest in zip(batch.shots, batch.images):
            if not re.fullmatch(r"[0-9a-f]{64}", digest):
                raise HTTPException(400, "Invalid uploaded image identifier")
            path = images / f"shot-{shot.number:02d}.png"
            try:
                shutil.copyfile(folder / digest, path)
            except FileNotFoundError:
                if dest.is_dir():
                    return _summary(_meta(ds_id))
                raise HTTPException(409, f"Shot {shot.number} needs uploading again")
            with Image.open(path) as image:
                if image.size != (shot.width, shot.height):
                    raise HTTPException(400, f"Shot {shot.number} dimensions differ from its generation metadata")
            _write_generated_sidecars(path, shot, batch.caption_traits.model_dump())
        result = _publish_generated(stage, dest, ds_id, batch)
    shutil.rmtree(folder, ignore_errors=True)
    return result


@router.post("/generated/{batch_id}")
async def save_generated(batch_id: UUID, request: Request):
    ds_id = f"character-{batch_id}"
    dest = ds_dir(ds_id)
    DATASETS_DIR.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        return _summary(_meta(ds_id))
    async with request.form(max_files=20, max_fields=1) as form:
        try:
            batch = GeneratedDataset.model_validate_json(form.get("manifest", ""))
        except (ValidationError, TypeError):
            raise HTTPException(400, "Invalid shot manifest")
        files = form.getlist("image")
        if (len(files) != len(batch.shots) or len({s.number for s in batch.shots}) != len(files)
                or len({s.job_id for s in batch.shots}) != len(files)):
            raise HTTPException(400, "Expected one unique output per selected shot")
        traits = batch.caption_traits.model_dump()
        with tempfile.TemporaryDirectory(dir=DATASETS_DIR, prefix=".import-") as temp:
            stage = Path(temp) / ds_id
            images = stage / "images"
            images.mkdir(parents=True)
            for shot, upload in zip(batch.shots, files):
                if not isinstance(upload, UploadFile) or not upload.size or upload.size > MAX_IMAGE_BYTES:
                    raise HTTPException(400, "Invalid output image size")
                data = await upload.read()
                try:
                    with Image.open(io.BytesIO(data)) as image:
                        if image.format != "PNG" or image.size != (shot.width, shot.height):
                            raise HTTPException(400, "Output dimensions or format differ from the shot metadata")
                        image.verify()
                except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
                    raise HTTPException(400, "Invalid output PNG")
                await _check_image_moderation(data)
                path = images / f"shot-{shot.number:02d}.png"
                path.write_bytes(data)
                _write_generated_sidecars(path, shot, traits)
            return _publish_generated(stage, dest, ds_id, batch)


@router.get("/{ds_id}")
def get_dataset(ds_id: str):
    meta = _meta(ds_id)
    return {**_summary(meta), "items": _items(ds_id),
            "autocaption": _autocaption_tasks.get(ds_id, {}).get("progress")}


@router.delete("/{ds_id}")
def delete_dataset(ds_id: str):
    _meta(ds_id)
    if ds_id in _autocaption_tasks:
        raise HTTPException(409, "Auto-captioning in progress — cancel it first")
    shutil.rmtree(ds_dir(ds_id))
    return {"ok": True}


def _image_path(ds_id: str, filename: str) -> Path:
    p = images_dir(ds_id) / safe_filename(filename)
    if not path_inside(images_dir(ds_id), p):
        raise HTTPException(400, "Bad filename")
    return p


async def _check_image_moderation(body: bytes):
    if moderation.is_enabled():
        verdict = await asyncio.to_thread(moderation.check_image, body)
        if not verdict["allowed"]:
            raise HTTPException(422, "Image blocked by moderation")


@router.post("/{ds_id}/images")
async def upload_image(ds_id: str, request: Request):
    _meta(ds_id)
    name = safe_filename(request.headers.get("x-pleo-filename", f"{new_id(6)}.png"))
    if Path(name).suffix.lower() not in IMAGE_EXTS:
        raise HTTPException(400, f"Unsupported extension (use {', '.join(sorted(IMAGE_EXTS))})")
    body = b""
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_IMAGE_BYTES:
            raise HTTPException(413, "Image too large")
    if not body:
        raise HTTPException(400, "Empty body")
    await _check_image_moderation(body)
    p = _image_path(ds_id, name)
    if p.exists():  # avoid silent overwrite
        p = p.with_stem(f"{p.stem}-{new_id(4)}")
    p.write_bytes(body)
    return {"file": p.name, "size": len(body)}


@router.get("/{ds_id}/images/{filename}")
def get_image(ds_id: str, filename: str):
    p = _image_path(ds_id, filename)
    if not p.exists():
        raise HTTPException(404, "No such image")
    return FileResponse(p)


@router.delete("/{ds_id}/images/{filename}")
def delete_image(ds_id: str, filename: str):
    p = _image_path(ds_id, filename)
    if not p.exists():
        raise HTTPException(404, "No such image")
    p.unlink()
    p.with_suffix(".txt").unlink(missing_ok=True)
    p.with_suffix(".json").unlink(missing_ok=True)
    return {"ok": True}


@router.put("/{ds_id}/caption")
def set_caption(ds_id: str, body: CaptionBody):
    p = _image_path(ds_id, body.file)
    if not p.exists():
        raise HTTPException(404, "No such image")
    p.with_suffix(".txt").write_text(body.caption.strip())
    return {"ok": True}


@router.put("/{ds_id}/trigger")
async def set_trigger(ds_id: str, body: TriggerBody):
    meta = _meta(ds_id)
    meta["trigger_word"] = body.trigger_word.strip()
    _save_meta(meta)
    return _summary(meta)


@router.post("/{ds_id}/trigger/apply")
def apply_trigger(ds_id: str):
    """Prepend the trigger word to every caption that doesn't contain it."""
    meta = _meta(ds_id)
    trigger = meta.get("trigger_word", "").strip()
    if not trigger:
        raise HTTPException(400, "Set a trigger word first")
    changed = 0
    for item in _items(ds_id):
        cap = item["caption"].strip()
        if trigger.lower() in cap.lower():
            continue
        p = _image_path(ds_id, item["file"]).with_suffix(".txt")
        p.write_text(f"{trigger}, {cap}" if cap else trigger)
        changed += 1
    return {"ok": True, "changed": changed}


def _trait_tags(traits: dict) -> list[str]:
    tags = []
    for key, noun in (("eye_colour", "eyes"), ("hair", "hair")):
        value = " ".join(traits.get(key, "").split()).strip(" ,.")
        if value:
            tags.append(value if re.search(rf"\b{noun}\b", value, re.I) else f"{value} {noun}")
    return tags


def _with_traits(caption: str, traits: dict) -> str:
    missing = [tag for tag in _trait_tags(traits)
               if not re.search(rf"(?<!\w){re.escape(tag)}(?!\w)", caption, re.I)]
    return caption + ("\n" + ", ".join(missing) if missing else "")


@router.put("/{ds_id}/caption-traits")
async def apply_caption_traits(ds_id: str, body: CaptionTraits):
    if ds_id in _autocaption_tasks:
        raise HTTPException(409, "Wait for auto-captioning to finish before applying traits")
    meta = _meta(ds_id)
    previous = _trait_tags(meta.get("caption_traits", {}))
    traits = body.model_dump()
    changed = 0
    for item in _items(ds_id):
        caption = item["caption"].strip()
        if not caption:
            continue  # Leave uncaptioned images eligible for the auto-caption queue.
        base, newline, tail = caption.rpartition("\n")
        # Only replace a standalone line in the format appended by this feature.
        managed_lines = [*previous, ", ".join(previous)]
        if newline and tail in managed_lines:
            caption = base
        updated = _with_traits(caption, traits)
        if updated != item["caption"].strip():
            _image_path(ds_id, item["file"]).with_suffix(".txt").write_text(updated)
            changed += 1
    meta["caption_traits"] = traits
    _save_meta(meta)
    return {"changed": changed}


# ---------------- auto-caption ----------------

@router.post("/{ds_id}/autocaption")
async def autocaption(ds_id: str, body: AutoCaptionBody):
    meta = _meta(ds_id)
    if captioner_manager.status()["status"] not in ("ready", "busy"):
        raise HTTPException(409, "Start the captioner model first")
    if ds_id in _autocaption_tasks:
        raise HTTPException(409, "Auto-captioning already running for this dataset")
    items = [i for i in _items(ds_id) if body.overwrite or not i["caption"].strip()]
    if not items:
        return {"ok": True, "queued": 0}
    task = {"cancel": False, "progress": {"done": 0, "total": len(items)}}
    _autocaption_tasks[ds_id] = task
    asyncio.get_running_loop().create_task(_autocaption_worker(ds_id, meta, items, task))
    return {"ok": True, "queued": len(items)}


async def _autocaption_worker(ds_id: str, meta: dict, items: list[dict], task: dict) -> None:
    trigger = meta.get("trigger_word", "").strip()
    try:
        for i, item in enumerate(items):
            if task["cancel"]:
                events.publish({"type": "autocaption", "dataset_id": ds_id, "status": "cancelled"})
                return
            p = _image_path(ds_id, item["file"])
            caption = await captioner_manager.caption_image(p.read_bytes())
            if trigger and trigger.lower() not in caption.lower():
                caption = f"{trigger}, {caption}"
            caption = _with_traits(caption, meta.get("caption_traits", {}))
            p.with_suffix(".txt").write_text(caption)
            task["progress"] = {"done": i + 1, "total": len(items)}
            events.publish({"type": "autocaption", "dataset_id": ds_id, "status": "running",
                            "done": i + 1, "total": len(items), "file": item["file"], "caption": caption})
    except Exception as e:
        events.publish({"type": "autocaption", "dataset_id": ds_id, "status": "error",
                        "file": item["file"], "detail": str(e)[:400] or type(e).__name__})
    else:
        events.publish({"type": "autocaption", "dataset_id": ds_id, "status": "done"})
    finally:
        _autocaption_tasks.pop(ds_id, None)


@router.post("/{ds_id}/autocaption/cancel")
def cancel_autocaption(ds_id: str):
    task = _autocaption_tasks.get(ds_id)
    if not task:
        raise HTTPException(404, "No auto-captioning running")
    task["cancel"] = True
    return {"ok": True}


# ---------------- pull from Hugging Face ----------------

@router.post("/{ds_id}/pull-hf")
def pull_hf(ds_id: str, body: HFPullBody):
    _meta(ds_id)
    import re
    repo = body.repo_id.strip().strip("/")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        raise HTTPException(400, "repo_id must look like org/name")
    threading.Thread(target=_pull_hf_worker, args=(ds_id, repo, body.api_key), daemon=True).start()
    return {"ok": True}


def _pull_hf_worker(ds_id: str, repo: str, token: str | None) -> None:
    try:
        from huggingface_hub import snapshot_download
        events.publish({"type": "dataset_pull", "dataset_id": ds_id, "status": "downloading", "repo": repo})
        snap = snapshot_download(repo, repo_type="dataset", token=token or None,
                                 cache_dir=str(config.HF_CACHE_DIR / "hub"))
        copied = 0
        for f in Path(snap).rglob("*"):
            if f.is_file() and f.suffix.lower() in IMAGE_EXTS:
                dest = images_dir(ds_id) / safe_filename(f.name)
                if dest.exists():
                    dest = dest.with_stem(f"{dest.stem}-{new_id(4)}")
                shutil.copyfile(f, dest)
                # bring matching caption sidecars along when the dataset has them
                cap = f.with_suffix(".txt")
                if cap.exists():
                    dest.with_suffix(".txt").write_text(cap.read_text())
                copied += 1
        events.publish({"type": "dataset_pull", "dataset_id": ds_id, "status": "done", "copied": copied})
    except Exception as e:
        events.publish({"type": "dataset_pull", "dataset_id": ds_id, "status": "error", "detail": str(e)[:300]})
