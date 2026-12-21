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

from runners import rife_vfi, seedvr2_runner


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


    def test_rife_readiness_and_fps_allowlist(self):
        u = self.upscaler
        self.assertEqual(u._VALID_TARGET_FPS, {0, 24, 30, 48, 60})
        with tempfile.TemporaryDirectory() as td:
            rdir = Path(td)
            with patch.object(u, "RIFE_MODELS_DIR", rdir):
                self.assertFalse(u._rife_ready())
                (rdir / u.RIFE_FILE).write_bytes(b"rife-weights")
                self.assertTrue(u._rife_ready())


class RifeVfiTest(unittest.TestCase):
    def test_schedule_20_to_60_exact_3x(self):
        sched = rife_vfi.compute_sample_schedule(101, 20.0, 60.0)
        self.assertEqual(len(sched), 301)
        self.assertEqual(sched[0], (0, 0, 0.0))
        self.assertEqual(sched[1][0:2], (0, 1))
        self.assertAlmostEqual(sched[1][2], 1 / 3, places=5)
        self.assertEqual(sched[2][0:2], (0, 1))
        self.assertAlmostEqual(sched[2][2], 2 / 3, places=5)
        self.assertEqual(sched[3], (1, 1, 0.0))
        self.assertEqual(sched[-1], (100, 100, 0.0))

    def test_schedule_20_to_30_arbitrary_1_5x(self):
        sched = rife_vfi.compute_sample_schedule(101, 20.0, 30.0)
        self.assertEqual(len(sched), 151)
        self.assertEqual(sched[0], (0, 0, 0.0))
        self.assertEqual(sched[1][0:2], (0, 1))
        self.assertAlmostEqual(sched[1][2], 2 / 3, places=5)
        self.assertEqual(sched[2][0:2], (1, 2))
        self.assertAlmostEqual(sched[2][2], 1 / 3, places=5)
        self.assertEqual(sched[3], (2, 2, 0.0))
        self.assertEqual(sched[-1], (100, 100, 0.0))
        # Ensure sequential decoder invariant: i0 never moves backward or jumps > 1
        prev_i0 = 0
        for i0, i1, t in sched:
            self.assertGreaterEqual(i0, prev_i0)
            self.assertLessEqual(i0 - prev_i0, 1)
            self.assertIn(i1, (i0, i0 + 1))
            self.assertGreaterEqual(t, 0.0)
            self.assertLess(t, 1.0)
            prev_i0 = i0

    def test_schedule_wan_16_to_30_and_60(self):
        s30 = rife_vfi.compute_sample_schedule(81, 16.0, 30.0)
        self.assertEqual(len(s30), 151)
        self.assertEqual(s30[0], (0, 0, 0.0))
        self.assertEqual(s30[-1], (80, 80, 0.0))

        s60 = rife_vfi.compute_sample_schedule(81, 16.0, 60.0)
        self.assertEqual(len(s60), 301)
        self.assertEqual(s60[-1], (80, 80, 0.0))

    def test_detect_rife_v426_config_shapes(self):
        class _FakeTensor:
            def __init__(self, shape):
                self.shape = shape

        sd = {
            "encode.cnn3.weight": _FakeTensor((16, 4, 4, 4)),
            "blocks.0.conv0.1.0.weight": _FakeTensor((192, 96, 3, 3)),
            "blocks.1.conv0.1.0.weight": _FakeTensor((128, 64, 3, 3)),
            "blocks.2.conv0.1.0.weight": _FakeTensor((96, 48, 3, 3)),
            "blocks.3.conv0.1.0.weight": _FakeTensor((64, 32, 3, 3)),
            "blocks.4.conv0.1.0.weight": _FakeTensor((32, 16, 3, 3)),
        }
        head_ch, channels = rife_vfi.detect_rife_config(sd)
        self.assertEqual(head_ch, 4)
        self.assertEqual(channels, (192, 128, 96, 64, 32))


if __name__ == "__main__":
    unittest.main()
