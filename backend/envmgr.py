"""Per-model virtual environments.

Each model gets its own venv under DATA/envs/<model_id>, created with
--system-site-packages so the big shared packages (torch, torchvision) come
from the container while model-specific libs (diffusers, transformers pins)
install per-env from runners/reqs/<file>.
"""
import shutil
import subprocess
import sys
import threading
from pathlib import Path

from fastapi import APIRouter, HTTPException

from . import config, events
from .auth import AUTHED
from .registry import get_component

router = APIRouter(prefix="/api/envs", tags=["envs"], dependencies=[AUTHED])

_states: dict[str, dict] = {}  # model_id -> {status, detail}
_lock = threading.Lock()


def env_dir(model_id: str) -> Path:
    return config.ENVS_DIR / model_id


def python_path(model_id: str) -> Path:
    d = env_dir(model_id)
    return d / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def env_status(model_id: str) -> dict:
    with _lock:
        state = _states.get(model_id)
    if state:
        return state
    if python_path(model_id).exists() and (env_dir(model_id) / ".pleo-ready").exists():
        return {"status": "ready", "detail": ""}
    if env_dir(model_id).exists():
        return {"status": "error", "detail": "env exists but install did not finish"}
    return {"status": "none", "detail": ""}


def _set_state(model_id: str, status: str, detail: str = "") -> None:
    with _lock:
        _states[model_id] = {"status": status, "detail": detail}
    events.publish({"type": "env", "model_id": model_id, "status": status, "detail": detail})


def _run_pip(model_id: str, *args: str) -> None:
    proc = subprocess.Popen(
        [str(python_path(model_id)), "-m", "pip", *args],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    assert proc.stdout is not None
    last_line = ""
    for line in proc.stdout:
        if line := line.strip():
            last_line = line
            _set_state(model_id, "installing", line[-200:])
    if proc.wait() != 0:
        raise RuntimeError(f"pip failed: {last_line[-250:] or 'no error output'}")


def _create_env_worker(model: dict) -> None:
    model_id = model["id"]
    d = env_dir(model_id)
    try:
        _set_state(model_id, "creating")
        subprocess.run(
            [sys.executable, "-m", "venv", "--system-site-packages", str(d)],
            check=True, capture_output=True, timeout=300,
        )
        wheels_dir = config.WHEELS_DIR / model_id
        offline = wheels_dir.is_dir() and any(wheels_dir.glob("*.whl"))
        reqs = config.ROOT / "runners" / "reqs" / model["reqs"]
        if offline and reqs.exists():
            _set_state(model_id, "installing", f"offline pip install -r {reqs.name}")
            _run_pip(model_id, "install", "--no-index", "--find-links", str(wheels_dir), "-r", str(reqs))
        else:
            _set_state(model_id, "installing", "upgrading pip")
            _run_pip(model_id, "install", "--upgrade", "pip")
            if reqs.exists():
                _set_state(model_id, "installing", f"pip install -r {reqs.name}")
                _run_pip(model_id, "install", "-r", str(reqs))
        (d / ".pleo-ready").touch()
        with _lock:
            _states.pop(model_id, None)
        events.publish({"type": "env", "model_id": model_id, "status": "ready", "detail": ""})
    except Exception as e:
        _set_state(model_id, "error", str(e)[:300])


def install_env_sync(model: dict) -> None:
    """Synchronous env installer used by one-click R2 restore."""
    model_id = model["id"]
    status = env_status(model_id)["status"]
    if status == "ready":
        return
    if status in ("creating", "installing"):
        raise RuntimeError("Environment install already in progress")
    if env_dir(model_id).exists():
        shutil.rmtree(env_dir(model_id))
    _create_env_worker(model)
    final = env_status(model_id)
    if final["status"] != "ready":
        raise RuntimeError(final.get("detail") or "Environment install failed")


@router.get("")
def list_envs():
    from .registry import all_components, all_models
    return {c["id"]: env_status(c["id"]) for c in all_models() + all_components()}


@router.post("/{model_id}/create")
def create_env(model_id: str):
    model = get_component(model_id)
    status = env_status(model_id)["status"]
    if status in ("creating", "installing"):
        raise HTTPException(409, "Environment install already in progress")
    if status == "ready":
        raise HTTPException(409, "Environment already exists")
    if env_dir(model_id).exists():
        shutil.rmtree(env_dir(model_id))
    threading.Thread(target=_create_env_worker, args=(model,), daemon=True).start()
    return {"ok": True}


@router.delete("/{model_id}")
def delete_env(model_id: str):
    get_component(model_id)
    status = env_status(model_id)["status"]
    if status in ("creating", "installing"):
        raise HTTPException(409, "Install in progress")
    if env_dir(model_id).exists():
        shutil.rmtree(env_dir(model_id))
    with _lock:
        _states.pop(model_id, None)
    events.publish({"type": "env", "model_id": model_id, "status": "none", "detail": ""})
    return {"ok": True}
