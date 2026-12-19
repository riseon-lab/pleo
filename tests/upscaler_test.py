"""Unit tests for SeedVR2 upscaler config, runner CLI assembly, and backend helpers."""
from __future__ import annotations

import io
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from runners import seedvr2_runner


def _install_stubs_for_upscaler():
    """Allow importing backend.upscaler offline even if fastapi/pydantic/httpx aren't installed."""
    if "fastapi" not in sys.modules:
        try:
            import fastapi  # noqa: F401
        except ModuleNotFoundError:
            fa = types.ModuleType("fastapi")

            class _HTTPException(Exception):
                def __init__(self, status_code: int, detail: str = ""):
                    super().__init__(detail)
                    self.status_code = status_code
                    self.detail = detail

            class _APIRouter:
                def __init__(self, *a, **kw): pass
                def get(self, *a, **kw): return lambda fn: fn
                def post(self, *a, **kw): return lambda fn: fn
                def delete(self, *a, **kw): return lambda fn: fn

            fa.APIRouter = _APIRouter
            fa.HTTPException = _HTTPException
            fa.Request = object
            fa.Depends = lambda x: x
            fa.Header = lambda *a, **kw: None
            sys.modules["fastapi"] = fa

    if "pydantic" not in sys.modules:
        try:
            import pydantic  # noqa: F401
        except ModuleNotFoundError:
            pd = types.ModuleType("pydantic")

            class _BaseModel:
                def __init__(self, **kw):
                    for k, v in kw.items():
                        setattr(self, k, v)

            pd.BaseModel = _BaseModel
            sys.modules["pydantic"] = pd

    if "httpx" not in sys.modules:
        try:
            import httpx  # noqa: F401
        except ModuleNotFoundError:
            hx = types.ModuleType("httpx")
            hx.Timeout = lambda *a, **kw: None
            hx.Client = object
            hx.AsyncClient = object
            sys.modules["httpx"] = hx

    # On host Python < 3.10 (container runs 3.11), sibling modules using PEP 604
    # `X | None` annotations without future annotations can't be imported directly.
    if sys.version_info < (3, 10):
        for name, attrs in (
            ("backend.events", {"publish": lambda ev: None}),
            ("backend.runner_manager", {"outbox_put": lambda *a, **kw: None, "stop_runner": lambda: None}),
            ("backend.auth", {"AUTHED": object()}),
            ("backend.envmgr", {"env_status": lambda _id: {"status": "none"}, "python_path": lambda _id: Path("python")}),
            ("backend.proc", {"runner_env": lambda _k=None: {}}),
        ):
            if name not in sys.modules:
                mod = types.ModuleType(name)
                for k, v in attrs.items():
                    setattr(mod, k, v)
                sys.modules[name] = mod


class SeedVR2ConfigTest(unittest.TestCase):
    def test_models_json_has_upscaler_component_and_reqs(self):
        data = json.loads((ROOT / "models.json").read_text())
        self.assertIn("upscaler", data.get("components", {}))
        comp = data["components"]["upscaler"]
        self.assertEqual(comp["repo_id"], "numz/SeedVR2_comfyUI")
        req_file = ROOT / "runners" / "reqs" / comp["reqs"]
        self.assertTrue(req_file.is_file(), f"Missing reqs file: {req_file}")
        req_text = req_file.read_text()
        for pkg in ("safetensors", "diffusers", "rotary-embedding-torch", "opencv-python-headless", "av"):
            self.assertIn(pkg, req_text)


class SeedVR2RunnerCmdTest(unittest.TestCase):
    def test_96gb_resident_image_command(self):
        cmd = seedvr2_runner.build_cli_cmd(
            Path("/data/seedvr2/inference_cli.py"),
            "/tmp/in.png",
            Path("/tmp/out.png"),
            kind="image",
            model_dir="/data/models/seedvr2",
            dit_model="seedvr2_ema_7b_sharp_fp16.safetensors",
            resolution=1440,
            color_correction="lab",
            seed=42,
            batch_size=1,
            total_gib=95.0,
        )
        self.assertIn("--attention_mode", cmd)
        self.assertEqual(cmd[cmd.index("--attention_mode") + 1], "sdpa")
        self.assertEqual(cmd[cmd.index("--output_format") + 1], "png")
        self.assertEqual(cmd[cmd.index("--max_resolution") + 1], "4096")
        self.assertNotIn("--dit_offload_device", cmd)
        self.assertNotIn("--vae_encode_tiled", cmd)

    def test_24gb_offload_and_block_swap_for_7b_fp16(self):
        cmd = seedvr2_runner.build_cli_cmd(
            Path("/data/seedvr2/inference_cli.py"),
            "/tmp/in.png",
            Path("/tmp/out.png"),
            kind="image",
            model_dir="/data/models/seedvr2",
            dit_model="seedvr2_ema_7b_sharp_fp16.safetensors",
            resolution=1440,
            color_correction="wavelet",
            seed=7,
            batch_size=1,
            total_gib=24.0,
        )
        self.assertIn("--dit_offload_device", cmd)
        self.assertIn("--vae_offload_device", cmd)
        self.assertIn("--vae_encode_tiled", cmd)
        self.assertIn("--vae_decode_tiled", cmd)
        self.assertIn("--blocks_to_swap", cmd)
        self.assertEqual(cmd[cmd.index("--blocks_to_swap") + 1], "16")

    def test_96gb_4k_video_uses_tiling_and_opencv_backend(self):
        cmd = seedvr2_runner.build_cli_cmd(
            Path("/data/seedvr2/inference_cli.py"),
            "/tmp/in.mp4",
            Path("/tmp/out_raw.mp4"),
            kind="video",
            model_dir="/data/models/seedvr2",
            dit_model="seedvr2_ema_7b_fp8_e4m3fn.safetensors",
            resolution=2160,
            color_correction="lab",
            seed=123,
            batch_size=9,
            total_gib=95.0,
        )
        self.assertEqual(cmd[cmd.index("--output_format") + 1], "mp4")
        self.assertEqual(cmd[cmd.index("--video_backend") + 1], "opencv")
        self.assertEqual(cmd[cmd.index("--batch_size") + 1], "9")
        self.assertIn("--uniform_batch_size", cmd)
        self.assertIn("--vae_encode_tiled", cmd)
        self.assertIn("--vae_decode_tiled", cmd)
        self.assertNotIn("--dit_offload_device", cmd)


class UpscalerBackendHelperTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        _install_stubs_for_upscaler()
        try:
            from PIL import Image  # noqa: F401
            cls.has_pil = True
        except ModuleNotFoundError:
            cls.has_pil = False
            pil = types.ModuleType("PIL")
            pil.Image = object
            sys.modules["PIL"] = pil
        from backend import upscaler
        cls.upscaler = upscaler

    def test_allowlist_and_model_readiness(self):
        u = self.upscaler
        self.assertIn("seedvr2_ema_7b_sharp_fp16.safetensors", u._MODEL_MAP)
        self.assertFalse(u._model_ready("../evil.safetensors"))

        with tempfile.TemporaryDirectory() as td:
            mdir = Path(td)
            with patch.object(u, "SEEDVR2_MODELS_DIR", mdir):
                self.assertFalse(u._model_ready("seedvr2_ema_7b_sharp_fp16.safetensors"))
                (mdir / "seedvr2_ema_7b_sharp_fp16.safetensors").write_bytes(b"weights")
                # Still not ready without VAE
                self.assertFalse(u._model_ready("seedvr2_ema_7b_sharp_fp16.safetensors"))
                (mdir / u.SEEDVR2_VAE_FILE).write_bytes(b"vae")
                self.assertTrue(u._model_ready("seedvr2_ema_7b_sharp_fp16.safetensors"))

    def test_mock_upscale_video_passthrough(self):
        u = self.upscaler
        with patch("time.sleep", return_value=None):
            data, mime, w, h = u._mock_upscale(b"fake-mp4-bytes", True, 1440)
        self.assertEqual(data, b"fake-mp4-bytes")
        self.assertEqual(mime, "video/mp4")
        self.assertIsNone(w)
        self.assertIsNone(h)

    def test_mock_upscale_image_scales_short_side(self):
        if not self.has_pil:
            self.skipTest("Pillow not installed in host Python")
        from PIL import Image
        u = self.upscaler
        buf = io.BytesIO()
        Image.new("RGB", (600, 400), color=(40, 120, 200)).save(buf, format="PNG")
        with patch("time.sleep", return_value=None):
            out, mime, w, h = u._mock_upscale(buf.getvalue(), False, 1200)
        self.assertEqual(mime, "image/png")
        self.assertEqual((w, h), (1800, 1200))
        with Image.open(io.BytesIO(out)) as img:
            self.assertEqual(img.size, (1800, 1200))


if __name__ == "__main__":
    unittest.main()
