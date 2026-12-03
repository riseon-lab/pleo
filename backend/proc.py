"""Shared subprocess helpers for auxiliary runners (captioner, trainer).
Mirrors the model runner's spawn/health/stop pattern."""
import asyncio
import json
import os
import subprocess
import sys
import time
from typing import Optional

import httpx

from . import config
from .envmgr import env_status, python_path


def pick_python(component_id: str) -> str:
    """Venv python in real mode; the backend's python in mock mode."""
    if config.MOCK:
        return sys.executable
    if env_status(component_id)["status"] != "ready":
        raise RuntimeError(f"Environment for {component_id} is not ready — create it first")
    return str(python_path(component_id))


def response_error(response: httpx.Response) -> str:
    try:
        detail = response.json().get("error")
    except (ValueError, AttributeError):
        detail = None
    return str(detail or response.text.strip() or f"HTTP {response.status_code}")[:800]


def runner_env(hf_key: Optional[str] = None) -> dict:
    """Env for runner subprocesses (inherited by anything they spawn).

    Unbuffered + faulthandler so a native crash leaves a traceback instead of
    dying silently with buffered output lost. HF_HUB_ENABLE_HF_TRANSFER was
    removed from huggingface_hub 1.x (RunPod images still export it, spamming
    a FutureWarning), and hf_xet's native downloader can segfault on some
    hosts — plain HTTP fallback is slower but never takes the process down.
    """
    env = dict(os.environ, PYTHONUNBUFFERED="1", PYTHONFAULTHANDLER="1")
    env.setdefault("PYTORCH_ALLOC_CONF", env.pop("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True"))
    env.pop("HF_HUB_ENABLE_HF_TRANSFER", None)
    env.setdefault("HF_HUB_DISABLE_XET", "1")
    if hf_key:
        env["HF_TOKEN"] = hf_key
    return env


def spawn(script_name: str, cfg: dict, port: int, python: str,
          hf_key: Optional[str] = None) -> subprocess.Popen:
    cfg_path = config.TMP_DIR / f"{script_name.replace('.py', '')}-{port}.json"
    cfg_path.write_text(json.dumps(cfg))
    return subprocess.Popen(
        [python, str(config.ROOT / "runners" / script_name),
         "--port", str(port), "--config", str(cfg_path)],
        cwd=str(config.ROOT), env=runner_env(hf_key),
    )


async def wait_health(proc: subprocess.Popen, port: int, timeout: float = 60) -> None:
    deadline = time.monotonic() + timeout
    async with httpx.AsyncClient(timeout=2) as client:
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                raise RuntimeError("Process exited during startup")
            try:
                r = await client.get(f"http://127.0.0.1:{port}/health")
                if r.status_code == 200:
                    return
            except httpx.HTTPError:
                pass
            await asyncio.sleep(0.3)
    raise RuntimeError("Process did not become healthy in time")


async def stop(proc: Optional[subprocess.Popen], port: int) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        async with httpx.AsyncClient(timeout=3) as client:
            await client.post(f"http://127.0.0.1:{port}/shutdown")
    except httpx.HTTPError:
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)
