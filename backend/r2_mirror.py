"""Self-owned Cloudflare R2 (S3-compatible) mirror for model weights, preview
decoders, and offline Python wheels.

Uses pure Python + httpx with AWS SigV4 signing so zero extra backend
dependencies (like boto3) are required.
"""
from __future__ import annotations

import concurrent.futures
import datetime
import fnmatch
import hashlib
import hmac
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Callable, Optional
from urllib.parse import quote, urlsplit

import httpx

from . import config
from .util import atomic_write_json, path_inside

PART_SIZE = 64 * 1024 * 1024  # 64 MiB multipart chunks (R2 max 10,000 parts)
EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()
# Packages already provided by the container via --system-site-packages.
_CONTAINER_PROVIDED_PREFIXES = (
    "torch-",
    "torchvision-",
    "torchaudio-",
    "triton-",
    "nvidia_",
    "cuda_",
)
_PREVIEW_REPO = "madebyollin/taeqi2_1"
_PREVIEW_REV = "5d62f11fee0068b4df7bd699ddab685e32174010"
_PREVIEW_FILENAME = "taeqi2_1_tinier.safetensors"


def env_r2_config() -> dict[str, str]:
    return {
        "endpoint": os.environ.get("PLEO_R2_ENDPOINT", "").strip().rstrip("/"),
        "bucket": os.environ.get("PLEO_R2_BUCKET", "").strip(),
        "access_key_id": os.environ.get("PLEO_R2_ACCESS_KEY_ID", "").strip(),
        "secret_access_key": os.environ.get("PLEO_R2_SECRET_ACCESS_KEY", "").strip(),
    }


def env_configured() -> bool:
    cfg = env_r2_config()
    return all(cfg.values())


def resolve_r2_config(override: Optional[dict] = None) -> dict[str, str]:
    base = env_r2_config()
    if override:
        for k in ("endpoint", "bucket", "access_key_id", "secret_access_key"):
            v = (override.get(k) or "").strip()
            if v:
                base[k] = v.rstrip("/") if k == "endpoint" else v
    missing = [k for k, v in base.items() if not v]
    if missing:
        raise ValueError(f"R2 credentials incomplete (missing: {', '.join(missing)}). Configure them in Settings or pod env vars.")
    parsed = urlsplit(base["endpoint"])
    if parsed.scheme not in ("https", "http") or not parsed.netloc:
        raise ValueError("R2 endpoint must be a valid https:// URL")
    return base


def local_model_dir(model_id: str) -> Path:
    return config.MODELS_DIR / model_id


def local_preview_dir(model_id: str) -> Path:
    return config.MODELS_DIR / f"{model_id}-preview"


def local_wheels_dir(model_id: str) -> Path:
    return config.WHEELS_DIR / model_id


def local_weights_ready(model_id: str) -> bool:
    d = local_model_dir(model_id)
    return (d / ".pleo-r2-ready").is_file() and (d / "model_index.json").is_file()


def local_preview_file(model_id: str) -> Optional[Path]:
    p = local_preview_dir(model_id) / _PREVIEW_FILENAME
    return p if p.is_file() else None


def local_wheels_ready(model_id: str) -> bool:
    d = local_wheels_dir(model_id)
    return d.is_dir() and any(d.glob("*.whl"))


# ---------------- AWS SigV4 S3 Client ----------------

def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _signing_key(secret: str, date_stamp: str, region: str = "auto", service: str = "s3") -> bytes:
    k_date = _hmac_sha256(("AWS4" + secret).encode("utf-8"), date_stamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, service)
    return _hmac_sha256(k_service, "aws4_request")


def _encode_uri(path: str) -> str:
    return quote(path, safe="/-_.~")


def _canonical_query(query: dict[str, str]) -> str:
    if not query:
        return ""
    items = sorted(
        (quote(str(k), safe="-_.~"), quote(str(v), safe="-_.~"))
        for k, v in query.items()
    )
    return "&".join(f"{k}={v}" for k, v in items)


class R2Client:
    def __init__(self, cfg: dict[str, str]):
        self.endpoint = cfg["endpoint"].rstrip("/")
        self.host = urlsplit(self.endpoint).netloc
        self.bucket = cfg["bucket"]
        self.access_key = cfg["access_key_id"]
        self.secret_key = cfg["secret_access_key"]
        self.region = "auto"

    def _signed_request(
        self,
        method: str,
        key: str,
        *,
        query: Optional[dict[str, str]] = None,
        payload_sha256: str = EMPTY_SHA256,
        extra_headers: Optional[dict[str, str]] = None,
    ) -> tuple[str, dict[str, str]]:
        now = datetime.datetime.now(datetime.timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")
        canonical_uri = _encode_uri(f"/{self.bucket}/{key.lstrip('/')}")
        canonical_qs = _canonical_query(query or {})
        canonical_headers = (
            f"host:{self.host}\n"
            f"x-amz-content-sha256:{payload_sha256}\n"
            f"x-amz-date:{amz_date}\n"
        )
        signed_headers = "host;x-amz-content-sha256;x-amz-date"
        canonical_request = "\n".join([
            method.upper(),
            canonical_uri,
            canonical_qs,
            canonical_headers,
            signed_headers,
            payload_sha256,
        ])
        scope = f"{date_stamp}/{self.region}/s3/aws4_request"
        string_to_sign = "\n".join([
            "AWS4-HMAC-SHA256",
            amz_date,
            scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ])
        sig = hmac.new(
            _signing_key(self.secret_key, date_stamp, self.region, "s3"),
            string_to_sign.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        auth = f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, SignedHeaders={signed_headers}, Signature={sig}"
        headers = {
            "Host": self.host,
            "x-amz-date": amz_date,
            "x-amz-content-sha256": payload_sha256,
            "Authorization": auth,
        }
        if extra_headers:
            headers.update(extra_headers)
        url = f"{self.endpoint}{canonical_uri}"
        if canonical_qs:
            url = f"{url}?{canonical_qs}"
        return url, headers

    def get_bytes(self, client: httpx.Client, key: str) -> bytes:
        url, headers = self._signed_request("GET", key)
        r = client.get(url, headers=headers)
        if r.status_code == 404:
            raise FileNotFoundError(f"R2 object not found: {key}")
        r.raise_for_status()
        return r.content

    def head_size(self, client: httpx.Client, key: str) -> Optional[int]:
        url, headers = self._signed_request("HEAD", key)
        r = client.head(url, headers=headers)
        if r.status_code == 404:
            return None
        r.raise_for_status()
        cl = r.headers.get("content-length")
        return int(cl) if cl and cl.isdigit() else None

    def put_bytes(self, client: httpx.Client, key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
        digest = hashlib.sha256(data).hexdigest()
        url, headers = self._signed_request(
            "PUT", key, payload_sha256=digest, extra_headers={"Content-Type": content_type}
        )
        r = client.put(url, headers=headers, content=data)
        r.raise_for_status()

    def upload_file(
        self,
        client: httpx.Client,
        key: str,
        src: Path,
        on_chunk: Optional[Callable[[int], None]] = None,
    ) -> None:
        size = src.stat().st_size
        if size <= PART_SIZE:
            data = src.read_bytes()
            self.put_bytes(client, key, data)
            if on_chunk:
                on_chunk(size)
            return

        # Multipart upload for large safetensors shards.
        url, headers = self._signed_request("POST", key, query={"uploads": ""})
        init_resp = client.post(url, headers=headers)
        init_resp.raise_for_status()
        root = ET.fromstring(init_resp.text)
        upload_id = next((el.text for el in root.iter() if el.tag.endswith("UploadId") and el.text), None)
        if not upload_id:
            raise RuntimeError(f"Failed to initiate multipart upload for {key}")

        parts: list[tuple[int, str]] = []
        try:
            with src.open("rb") as f:
                part_num = 1
                while True:
                    chunk = f.read(PART_SIZE)
                    if not chunk:
                        break
                    digest = hashlib.sha256(chunk).hexdigest()
                    p_url, p_headers = self._signed_request(
                        "PUT", key,
                        query={"partNumber": str(part_num), "uploadId": upload_id},
                        payload_sha256=digest,
                    )
                    pr = client.put(p_url, headers=p_headers, content=chunk)
                    pr.raise_for_status()
                    etag = pr.headers.get("etag")
                    if not etag:
                        raise RuntimeError(f"Missing ETag for part {part_num} of {key}")
                    parts.append((part_num, etag))
                    if on_chunk:
                        on_chunk(len(chunk))
                    part_num += 1

            xml_parts = "".join(
                f"<Part><PartNumber>{num}</PartNumber><ETag>{etag}</ETag></Part>"
                for num, etag in parts
            )
            complete_body = f"<CompleteMultipartUpload>{xml_parts}</CompleteMultipartUpload>".encode("utf-8")
            c_url, c_headers = self._signed_request(
                "POST", key,
                query={"uploadId": upload_id},
                payload_sha256=hashlib.sha256(complete_body).hexdigest(),
                extra_headers={"Content-Type": "application/xml"},
            )
            cr = client.post(c_url, headers=c_headers, content=complete_body)
            cr.raise_for_status()
        except Exception:
            try:
                a_url, a_headers = self._signed_request("DELETE", key, query={"uploadId": upload_id})
                client.delete(a_url, headers=a_headers)
            except Exception:
                pass
            raise

    def download_file(
        self,
        client: httpx.Client,
        key: str,
        dest: Path,
        expected_sha256: Optional[str] = None,
        on_chunk: Optional[Callable[[int], None]] = None,
    ) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".r2tmp")
        url, headers = self._signed_request("GET", key)
        digest = hashlib.sha256()
        try:
            with client.stream("GET", url, headers=headers) as r:
                if r.status_code == 404:
                    raise FileNotFoundError(f"R2 object not found: {key}")
                r.raise_for_status()
                with tmp.open("wb") as out:
                    for chunk in r.iter_bytes(chunk_size=1024 * 1024):
                        if not chunk:
                            continue
                        out.write(chunk)
                        digest.update(chunk)
                        if on_chunk:
                            on_chunk(len(chunk))
            if expected_sha256 and digest.hexdigest() != expected_sha256:
                raise RuntimeError(f"SHA-256 mismatch for {key}")
            os.replace(tmp, dest)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise


# ---------------- Mirror Push / Pull ----------------

def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _find_local_weights_source(model: dict) -> Optional[Path]:
    """Return the directory containing resolved model weights (local mirror or HF cache snapshot)."""
    local = local_model_dir(model["id"])
    if local_weights_ready(model["id"]):
        return local
    snap_root = config.HF_CACHE_DIR / "hub" / ("models--" + model["repo_id"].replace("/", "--")) / "snapshots"
    if not snap_root.is_dir():
        return None
    revision = model.get("revision")
    if revision and (snap_root / revision).is_dir():
        return snap_root / revision
    candidates = sorted(
        (p for p in snap_root.iterdir() if p.is_dir() and (p / "model_index.json").is_file()),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    return candidates[0] if candidates else None


def _ensure_preview_source(model: dict, hf_key: Optional[str] = None) -> Optional[Path]:
    if model.get("family") != "qwen-image-2.1":
        return None
    existing = local_preview_file(model["id"])
    if existing:
        return existing
    from huggingface_hub import hf_hub_download
    path = Path(hf_hub_download(
        _PREVIEW_REPO, _PREVIEW_FILENAME, revision=_PREVIEW_REV,
        cache_dir=str(config.HF_CACHE_DIR / "hub"), token=hf_key or None,
    ))
    return path if path.is_file() else None


def _prepare_wheels(model: dict) -> list[Path]:
    """Download offline Python wheels for the model's requirements (excluding
    container-provided torch/nvidia/triton packages)."""
    reqs_name = model.get("reqs")
    if not reqs_name:
        return []
    reqs = config.ROOT / "runners" / "reqs" / reqs_name
    if not reqs.is_file():
        return []
    out_dir = local_wheels_dir(model["id"])
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    # Use the model venv's python if present, otherwise the backend python.
    from .envmgr import python_path
    py = python_path(model["id"])
    exe = str(py) if py.is_file() else sys.executable
    subprocess.run(
        [exe, "-m", "pip", "download", "-r", str(reqs), "-d", str(out_dir)],
        check=True, capture_output=True, text=True, timeout=600,
    )
    wheels: list[Path] = []
    for p in sorted(out_dir.iterdir()):
        if not p.is_file() or p.suffix not in (".whl", ".gz", ".zip"):
            continue
        low = p.name.lower()
        if any(low.startswith(prefix) for prefix in _CONTAINER_PROVIDED_PREFIXES):
            p.unlink(missing_ok=True)
            continue
        wheels.append(p)
    return wheels


_DISTILLED_IGNORE_PATTERNS = (
    "transformer/diffusion_pytorch_model*.safetensors",
    "transformer_2/diffusion_pytorch_model*.safetensors",
)


def _find_expert_sources(model: dict) -> list[tuple[str, Path]]:
    experts = model.get("distilled_experts")
    if not experts:
        return []
    filenames = [experts["high_noise_file"], experts["low_noise_file"]]
    local_experts = local_model_dir(model["id"]) / "experts"
    if all((local_experts / fn).is_file() for fn in filenames):
        return [(fn, (local_experts / fn).resolve()) for fn in filenames]
    snap_root = config.HF_CACHE_DIR / "hub" / ("models--" + experts["repo_id"].replace("/", "--")) / "snapshots"
    if not snap_root.is_dir():
        raise RuntimeError(f"Download distilled experts for {model['name']} before mirroring to R2")
    rev = experts.get("revision")
    dirs = [snap_root / rev] if rev and (snap_root / rev).is_dir() else [p for p in snap_root.iterdir() if p.is_dir()]
    for d in dirs:
        if all((d / fn).is_file() for fn in filenames):
            return [(fn, (d / fn).resolve()) for fn in filenames]
    raise RuntimeError(f"Download distilled experts for {model['name']} before mirroring to R2")


def _collect_dir_files(base: Path, ignore_patterns: tuple[str, ...] = ()) -> list[tuple[str, Path]]:
    out = []
    for p in sorted(base.rglob("*")):
        if not p.is_file():
            continue
        if p.name.startswith(".pleo-") or p.name.endswith(".r2tmp"):
            continue
        rel = p.relative_to(base).as_posix()
        if rel.startswith("experts/"):
            continue
        if ignore_patterns and any(fnmatch.fnmatch(rel, pat) for pat in ignore_patterns):
            continue
        out.append((rel, p.resolve()))
    return out


def push_model_to_r2(
    model: dict,
    r2_cfg: dict[str, str],
    on_progress: Optional[Callable[[dict], None]] = None,
    hf_key: Optional[str] = None,
) -> dict:
    """Mirror an already-downloaded model's weights, distilled experts, preview
    decoder, and offline Python wheels into the configured private R2 bucket."""
    model_id = model["id"]
    src_dir = _find_local_weights_source(model)
    if not src_dir:
        raise RuntimeError(f"Download weights for {model['name']} before mirroring to R2")

    def emit(stage: str, done_bytes: int, total_bytes: int):
        if on_progress:
            pct = min(100, round(done_bytes / total_bytes * 100, 1)) if total_bytes else 0
            on_progress({"stage": stage, "bytes": done_bytes, "total_bytes": total_bytes, "progress": pct})

    emit("Collecting files & wheels…", 0, 0)
    ignore = _DISTILLED_IGNORE_PATTERNS if model.get("distilled_experts") else ()
    weight_files = _collect_dir_files(src_dir, ignore_patterns=ignore)
    if not weight_files:
        raise RuntimeError("No model weight files found on disk")

    expert_entries = _find_expert_sources(model)

    preview_entries: list[tuple[str, Path]] = []
    try:
        prev = _ensure_preview_source(model, hf_key=hf_key)
        if prev:
            preview_entries.append((_PREVIEW_FILENAME, prev.resolve()))
    except Exception:
        pass

    wheel_entries: list[tuple[str, Path]] = []
    if not config.MOCK:
        wheel_paths = _prepare_wheels(model)
        wheel_entries = [(p.name, p) for p in wheel_paths]

    # Build upload plan: (section, rel_path, r2_key, local_path, size)
    plan: list[tuple[str, str, str, Path, int]] = []
    for section, items in (
        ("weights", weight_files),
        ("experts", expert_entries),
        ("preview", preview_entries),
        ("wheels", wheel_entries),
    ):
        for rel, path in items:
            plan.append((section, rel, f"{model_id}/{section}/{rel}", path, path.stat().st_size))

    total_bytes = sum(item[4] for item in plan)
    r2 = R2Client(r2_cfg)

    # Check existing manifest so re-runs skip already-uploaded identical files.
    existing_hashes: dict[str, tuple[int, str]] = {}
    timeout = httpx.Timeout(30.0, read=600.0, write=600.0)
    with httpx.Client(timeout=timeout) as client:
        try:
            old = json.loads(r2.get_bytes(client, f"{model_id}/manifest.json"))
            for section in ("weights", "experts", "preview", "wheels"):
                for entry in old.get(section, []):
                    existing_hashes[f"{model_id}/{section}/{entry['path']}"] = (entry["size"], entry["sha256"])
        except Exception:
            pass

    lock = threading.Lock()
    done_bytes = 0
    manifest_sections: dict[str, list[dict]] = {"weights": [], "experts": [], "preview": [], "wheels": []}

    def add_bytes(n: int):
        nonlocal done_bytes
        with lock:
            done_bytes += n
            cur = done_bytes
        emit("Uploading to R2…", cur, total_bytes)

    emit("Hashing & uploading to R2…", 0, total_bytes)

    def upload_one(item: tuple[str, str, str, Path, int]):
        section, rel, key, path, size = item
        sha = _sha256_file(path)
        with httpx.Client(timeout=timeout) as client:
            prev_info = existing_hashes.get(key)
            if prev_info == (size, sha) and r2.head_size(client, key) == size:
                add_bytes(size)
            else:
                r2.upload_file(client, key, path, on_chunk=add_bytes)
        with lock:
            manifest_sections[section].append({"path": rel, "size": size, "sha256": sha})

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futs = [pool.submit(upload_one, item) for item in plan]
        for fut in futs:
            fut.result()

    for section in manifest_sections:
        manifest_sections[section].sort(key=lambda e: e["path"])

    manifest = {
        "version": 1,
        "model_id": model_id,
        "repo_id": model["repo_id"],
        "created": time.time(),
        "total_bytes": total_bytes,
        **manifest_sections,
    }
    with httpx.Client(timeout=timeout) as client:
        r2.put_bytes(
            client,
            f"{model_id}/manifest.json",
            json.dumps(manifest, indent=2).encode("utf-8"),
            content_type="application/json",
        )
    emit("Mirror complete", total_bytes, total_bytes)
    return manifest


def _validate_rel(base: Path, rel: str) -> Path:
    target = (base / rel).resolve()
    if not path_inside(base.resolve(), target):
        raise ValueError(f"Unsafe manifest path: {rel}")
    return target


def install_model_from_r2(
    model: dict,
    r2_cfg: dict[str, str],
    on_progress: Optional[Callable[[dict], None]] = None,
) -> dict:
    """One-click restore of weights, preview decoder, and offline Python wheels
    from a private R2 bucket (followed by offline venv creation if needed)."""
    model_id = model["id"]
    r2 = R2Client(r2_cfg)
    timeout = httpx.Timeout(30.0, read=600.0, write=120.0)

    def emit(stage: str, done_bytes: int, total_bytes: int):
        if on_progress:
            pct = min(100, round(done_bytes / total_bytes * 100, 1)) if total_bytes else 0
            on_progress({"stage": stage, "bytes": done_bytes, "total_bytes": total_bytes, "progress": pct})

    emit("Fetching R2 manifest…", 0, 0)
    with httpx.Client(timeout=timeout) as client:
        manifest = json.loads(r2.get_bytes(client, f"{model_id}/manifest.json"))

    if manifest.get("version") != 1 or not manifest.get("weights"):
        raise RuntimeError("Invalid R2 model manifest")

    weights_root = local_model_dir(model_id)
    experts_root = weights_root / "experts"
    preview_root = local_preview_dir(model_id)
    wheels_root = local_wheels_dir(model_id)
    weights_root.mkdir(parents=True, exist_ok=True)

    # Clear ready marker while updating.
    ready_marker = weights_root / ".pleo-r2-ready"
    ready_marker.unlink(missing_ok=True)

    jobs: list[tuple[str, Path, int, Optional[str]]] = []
    for section, dest_root in (
        ("weights", weights_root),
        ("experts", experts_root),
        ("preview", preview_root),
        ("wheels", wheels_root),
    ):
        for entry in manifest.get(section, []):
            dest = _validate_rel(dest_root, entry["path"])
            jobs.append((f"{model_id}/{section}/{entry['path']}", dest, int(entry["size"]), entry.get("sha256")))

    total_bytes = sum(j[2] for j in jobs)
    lock = threading.Lock()
    done_bytes = 0

    def add_bytes(n: int):
        nonlocal done_bytes
        with lock:
            done_bytes += n
            cur = done_bytes
        emit("Downloading from R2…", cur, total_bytes)

    emit("Downloading from R2…", 0, total_bytes)

    def download_one(job: tuple[str, Path, int, Optional[str]]):
        key, dest, size, sha = job
        if dest.is_file() and dest.stat().st_size == size:
            if not sha or _sha256_file(dest) == sha:
                add_bytes(size)
                return
        with httpx.Client(timeout=timeout) as client:
            r2.download_file(client, key, dest, expected_sha256=sha, on_chunk=add_bytes)

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futs = [pool.submit(download_one, job) for job in jobs]
        for fut in futs:
            fut.result()

    atomic_write_json(ready_marker, {"source": "r2", "model_id": model_id, "installed": time.time()})

    # If wheels were bundled and we're not in mock mode, build the offline venv automatically.
    if not config.MOCK and manifest.get("wheels"):
        from .envmgr import env_status, install_env_sync
        if env_status(model_id)["status"] != "ready":
            emit("Installing offline Python environment…", total_bytes, total_bytes)
            install_env_sync(model)

    emit("Ready", total_bytes, total_bytes)
    return manifest


def _cli() -> None:
    if len(sys.argv) < 3 or sys.argv[1] not in ("push", "pull"):
        print("Usage: python -m backend.r2_mirror <push|pull> <model_id>", file=sys.stderr)
        sys.exit(2)
    action, model_id = sys.argv[1], sys.argv[2]
    config.ensure_dirs()
    from .registry import get_model
    model = get_model(model_id)
    cfg = resolve_r2_config()

    def log(p: dict):
        print(f"[{model_id}] {p['stage']} ({p['progress']}%)", flush=True)

    if action == "push":
        push_model_to_r2(model, cfg, on_progress=log, hf_key=os.environ.get("HF_TOKEN"))
    else:
        install_model_from_r2(model, cfg, on_progress=log)


if __name__ == "__main__":
    _cli()
