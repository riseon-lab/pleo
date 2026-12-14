"""Unit tests for backend.r2_mirror (SigV4 signing, multipart upload, push/pull,
SHA-256 integrity, and manifest path traversal guard)."""
from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import types
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# Allow running offline even when httpx is not installed in the host Python.
if "httpx" not in sys.modules:
    try:
        import httpx  # noqa: F401
    except ModuleNotFoundError:
        fake_httpx = types.ModuleType("httpx")
        class _Timeout:
            def __init__(self, *a, **kw): pass
        fake_httpx.Timeout = _Timeout
        fake_httpx.Client = object
        sys.modules["httpx"] = fake_httpx

from backend import config, r2_mirror


class _FakeResponse:
    def __init__(self, status_code=200, content=b"", headers=None):
        self.status_code = status_code
        self.content = content
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}

    @property
    def text(self):
        return self.content.decode("utf-8")

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def iter_bytes(self, chunk_size=1024):
        for i in range(0, len(self.content), chunk_size):
            yield self.content[i : i + chunk_size]

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class _FakeS3Store:
    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.uploads: dict[str, tuple[str, dict[int, bytes]]] = {}
        self.puts = 0
        self.multipart_completes = 0
        self.last_auth_header = ""

    def client_factory(self, *args, **kwargs):
        store = self

        class _Client:
            def __enter__(self): return self
            def __exit__(self, *a): return False

            def _key_and_qs(self, url, headers):
                assert "Authorization" in headers and headers["Authorization"].startswith("AWS4-HMAC-SHA256 ")
                store.last_auth_header = headers["Authorization"]
                u = urlsplit(url)
                return unquote(u.path.lstrip("/")), parse_qs(u.query, keep_blank_values=True)

            def get(self, url, headers=None):
                key, _ = self._key_and_qs(url, headers or {})
                if key not in store.objects:
                    return _FakeResponse(404)
                return _FakeResponse(200, store.objects[key])

            def stream(self, method, url, headers=None):
                assert method == "GET"
                return self.get(url, headers=headers)

            def head(self, url, headers=None):
                key, _ = self._key_and_qs(url, headers or {})
                if key not in store.objects:
                    return _FakeResponse(404)
                return _FakeResponse(200, b"", {"content-length": str(len(store.objects[key]))})

            def put(self, url, headers=None, content=b""):
                key, qs = self._key_and_qs(url, headers or {})
                if "uploadId" in qs and "partNumber" in qs:
                    uid = qs["uploadId"][0]
                    pnum = int(qs["partNumber"][0])
                    store.uploads[uid][1][pnum] = bytes(content)
                    etag = f'"{hashlib.md5(content).hexdigest()}"'
                    return _FakeResponse(200, b"", {"etag": etag})
                store.objects[key] = bytes(content)
                store.puts += 1
                return _FakeResponse(200)

            def post(self, url, headers=None, content=b""):
                key, qs = self._key_and_qs(url, headers or {})
                if "uploads" in qs:
                    uid = f"up-{len(store.uploads) + 1}"
                    store.uploads[uid] = (key, {})
                    xml = f'<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><UploadId>{uid}</UploadId></InitiateMultipartUploadResult>'
                    return _FakeResponse(200, xml.encode())
                if "uploadId" in qs:
                    uid = qs["uploadId"][0]
                    target_key, parts = store.uploads.pop(uid)
                    store.objects[target_key] = b"".join(parts[k] for k in sorted(parts))
                    store.multipart_completes += 1
                    return _FakeResponse(200, b"<CompleteMultipartUploadResult/>")
                return _FakeResponse(400)

            def delete(self, url, headers=None):
                _, qs = self._key_and_qs(url, headers or {})
                if "uploadId" in qs:
                    store.uploads.pop(qs["uploadId"][0], None)
                return _FakeResponse(204)

        return _Client()


def main():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        cfg_r2 = {
            "endpoint": "https://915383348b8d6362b4ad376618331245.r2.cloudflarestorage.com",
            "bucket": "pleo-models",
            "access_key_id": "test-access-key",
            "secret_access_key": "test-secret-key",
        }
        model = {
            "id": "qwen-image-2.1",
            "name": "Qwen Image 2.1",
            "family": "qwen-image-2.1",
            "repo_id": "Qwen/Qwen-Image-2.1",
            "reqs": "qwen-image-2.1.txt",
        }

        # Seed a fake HF cache snapshot (small config + large shard > PART_SIZE)
        hf_dir = tmp / "hf-cache"
        snap = hf_dir / "hub" / "models--Qwen--Qwen-Image-2.1" / "snapshots" / "rev1"
        (snap / "transformer").mkdir(parents=True)
        (snap / "model_index.json").write_text('{"_class_name": "QwenImage21Pipeline"}')
        big_bytes = b"Q" * 3000 + b"W" * 2500  # 5500 bytes (> 2048 PART_SIZE below)
        (snap / "transformer" / "shard.safetensors").write_bytes(big_bytes)

        prev_file = tmp / "taeqi2_1_tinier.safetensors"
        prev_file.write_bytes(b"PREVIEW-WEIGHTS")

        store = _FakeS3Store()
        with patch.object(config, "HF_CACHE_DIR", hf_dir), \
             patch.object(config, "MODELS_DIR", tmp / "models"), \
             patch.object(config, "WHEELS_DIR", tmp / "wheels"), \
             patch.object(config, "MOCK", True), \
             patch.object(r2_mirror, "PART_SIZE", 2048), \
             patch.object(r2_mirror, "_ensure_preview_source", return_value=prev_file), \
             patch.object(r2_mirror.httpx, "Client", side_effect=store.client_factory):

            # 1. Push to R2 (uses multipart for >2048 byte shard + PUT for small files)
            manifest = r2_mirror.push_model_to_r2(model, cfg_r2)
            assert store.multipart_completes == 1, f"expected 1 multipart upload, got {store.multipart_completes}"
            assert "pleo-models/qwen-image-2.1/manifest.json" in store.objects
            assert len(manifest["weights"]) == 2
            assert len(manifest["preview"]) == 1
            assert "Credential=test-access-key/" in store.last_auth_header

            # 2. Re-push skips unchanged files
            puts_before = store.puts
            mp_before = store.multipart_completes
            r2_mirror.push_model_to_r2(model, cfg_r2)
            assert store.multipart_completes == mp_before, "unchanged large shard should be skipped"
            assert store.puts == puts_before + 1, "only manifest.json should be re-PUT"

            # 3. Install from R2 into fresh local dirs
            assert not r2_mirror.local_weights_ready("qwen-image-2.1")
            r2_mirror.install_model_from_r2(model, cfg_r2)
            assert r2_mirror.local_weights_ready("qwen-image-2.1")
            assert (r2_mirror.local_model_dir("qwen-image-2.1") / "transformer" / "shard.safetensors").read_bytes() == big_bytes
            assert r2_mirror.local_preview_file("qwen-image-2.1").read_bytes() == b"PREVIEW-WEIGHTS"

            # 4. Tampered object triggers SHA-256 mismatch
            store.objects["pleo-models/qwen-image-2.1/weights/model_index.json"] = b"CORRUPTED"
            (r2_mirror.local_model_dir("qwen-image-2.1") / "model_index.json").unlink()
            try:
                r2_mirror.install_model_from_r2(model, cfg_r2)
                raise AssertionError("expected SHA-256 mismatch")
            except RuntimeError as e:
                assert "SHA-256 mismatch" in str(e)

            # 5. Path traversal in manifest is rejected
            bad_manifest = json.loads(store.objects["pleo-models/qwen-image-2.1/manifest.json"])
            bad_manifest["weights"].append({"path": "../../escape.txt", "size": 4, "sha256": ""})
            store.objects["pleo-models/qwen-image-2.1/manifest.json"] = json.dumps(bad_manifest).encode()
            try:
                r2_mirror.install_model_from_r2(model, cfg_r2)
                raise AssertionError("expected path traversal rejection")
            except ValueError as e:
                assert "Unsafe manifest path" in str(e)

            # 6. Distilled-experts model (Wan 2.2) skips ignored base DiTs and mirrors experts/
            wan_model = {
                "id": "wan-2.2-i2v-a14b-lightning",
                "name": "Wan 2.2",
                "family": "wan2.2-i2v",
                "repo_id": "Wan-AI/Wan2.2-I2V-A14B-Diffusers",
                "revision": "revW",
                "reqs": "wan-2.2.txt",
                "distilled_experts": {
                    "repo_id": "lightx2v/Wan2.2-Distill-Models",
                    "revision": "revE",
                    "high_noise_file": "high.safetensors",
                    "low_noise_file": "low.safetensors",
                },
            }
            wan_snap = hf_dir / "hub" / "models--Wan-AI--Wan2.2-I2V-A14B-Diffusers" / "snapshots" / "revW"
            (wan_snap / "transformer").mkdir(parents=True)
            (wan_snap / "model_index.json").write_text("{}")
            (wan_snap / "transformer" / "config.json").write_text("{}")
            (wan_snap / "transformer" / "diffusion_pytorch_model-00001.safetensors").write_bytes(b"SKIP-ME")
            exp_snap = hf_dir / "hub" / "models--lightx2v--Wan2.2-Distill-Models" / "snapshots" / "revE"
            exp_snap.mkdir(parents=True)
            (exp_snap / "high.safetensors").write_bytes(b"HIGH-EXPERT")
            (exp_snap / "low.safetensors").write_bytes(b"LOW-EXPERT")

            wan_manifest = r2_mirror.push_model_to_r2(wan_model, cfg_r2)
            weight_paths = [e["path"] for e in wan_manifest["weights"]]
            assert "transformer/config.json" in weight_paths
            assert "transformer/diffusion_pytorch_model-00001.safetensors" not in weight_paths
            assert [e["path"] for e in wan_manifest["experts"]] == ["high.safetensors", "low.safetensors"]

            r2_mirror.install_model_from_r2(wan_model, cfg_r2)
            assert r2_mirror.local_weights_ready("wan-2.2-i2v-a14b-lightning")
            assert (r2_mirror.local_model_dir("wan-2.2-i2v-a14b-lightning") / "experts" / "high.safetensors").read_bytes() == b"HIGH-EXPERT"
            assert (r2_mirror.local_model_dir("wan-2.2-i2v-a14b-lightning") / "experts" / "low.safetensors").read_bytes() == b"LOW-EXPERT"

    print("PASS r2_mirror SigV4, multipart upload, resumable push, verified pull, distilled experts, and traversal guard")


if __name__ == "__main__":
    main()
