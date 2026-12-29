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


def _env_key(model_id: str) -> str:
    try:
        return get_component(model_id).get("env_id") or model_id
    except Exception:
        return model_id


def _shared_ids(env_key: str) -> list[str]:
    from .registry import all_components, all_models
    ids = [c["id"] for c in all_models() + all_components() if (c.get("env_id") or c["id"]) == env_key]
    return ids or [env_key]


def env_dir(model_id: str) -> Path:
    return config.ENVS_DIR / _env_key(model_id)


def python_path(model_id: str) -> Path:
    d = env_dir(model_id)
    return d / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def env_status(model_id: str) -> dict:
    key = _env_key(model_id)
    with _lock:
        state = _states.get(key)
    if state:
        return state
    if python_path(key).exists() and (env_dir(key) / ".pleo-ready").exists():
        return {"status": "ready", "detail": ""}
    if env_dir(key).exists():
        return {"status": "error", "detail": "env exists but install did not finish"}
    return {"status": "none", "detail": ""}


def _set_state(model_id: str, status: str, detail: str = "") -> None:
    key = _env_key(model_id)
    with _lock:
        _states[key] = {"status": status, "detail": detail}
    for mid in _shared_ids(key):
        events.publish({"type": "env", "model_id": mid, "status": status, "detail": detail})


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
    key = _env_key(model["id"])
    d = env_dir(key)
    try:
        _set_state(key, "creating")
        subprocess.run(
            [sys.executable, "-m", "venv", "--system-site-packages", str(d)],
            check=True, capture_output=True, timeout=300,
        )
        wheels_dir = config.WHEELS_DIR / key
        offline = wheels_dir.is_dir() and any(wheels_dir.glob("*.whl"))
        reqs = config.ROOT / "runners" / "reqs" / model["reqs"]
        if offline and reqs.exists():
            _set_state(key, "installing", f"offline pip install -r {reqs.name}")
            _run_pip(key, "install", "--no-index", "--find-links", str(wheels_dir), "-r", str(reqs))
        else:
            _set_state(key, "installing", "upgrading pip")
            _run_pip(key, "install", "--upgrade", "pip")
            if reqs.exists():
                _set_state(key, "installing", f"pip install -r {reqs.name}")
                _run_pip(key, "install", "-r", str(reqs))
        (d / ".pleo-ready").touch()
        with _lock:
            _states.pop(key, None)
        for mid in _shared_ids(key):
            events.publish({"type": "env", "model_id": mid, "status": "ready", "detail": ""})
    except Exception as e:
        _set_state(key, "error", str(e)[:300])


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
    key = _env_key(model_id)
    status = env_status(key)["status"]
    if status in ("creating", "installing"):
        raise HTTPException(409, "Install in progress")
    if env_dir(key).exists():
        shutil.rmtree(env_dir(key))
    with _lock:
        _states.pop(key, None)
    for mid in _shared_ids(key):
        events.publish({"type": "env", "model_id": mid, "status": "none", "detail": ""})
    return {"ok": True}
