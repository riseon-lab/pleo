"""Captioner failures must reach Data Studio with a single terminal outcome."""
import asyncio
from pathlib import Path
import sys
from unittest.mock import AsyncMock, Mock, patch

import httpx
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend import captioner_manager as manager, datasets
from runners.captioner import error_detail


async def main():
    request = httpx.Request("GET", "https://huggingface.co/api/kernels/example")
    response = httpx.Response(429, request=request, headers={"Retry-After": "287"})
    error = ValueError("Could not verify publisher")
    error.__cause__ = httpx.HTTPStatusError("quota exhausted", request=request, response=response)
    detail = error_detail(error)
    assert "rate limit" in detail and "287 seconds" in detail

    client = AsyncMock()
    client.post.return_value = httpx.Response(500, json={"error": detail})
    process = Mock()
    process.poll.return_value = None
    with patch.dict(manager._state, status="stopped", proc=None, error=None), \
         patch.object(manager.proc, "pick_python", return_value=sys.executable), \
         patch.object(manager.proc, "spawn", return_value=process), \
         patch.object(manager.proc, "stop", new_callable=AsyncMock), \
         patch.object(manager.proc, "wait_health", new_callable=AsyncMock), \
         patch.object(manager.httpx, "AsyncClient") as factory:
        factory.return_value.__aenter__.return_value = client
        try:
            await manager.start(None)
        except HTTPException as exc:
            assert detail in exc.detail and manager.status()["error"] == exc.detail
        else:
            raise AssertionError("startup should fail")

    for outcome in ("done", "cancelled", "error"):
        path = Mock()
        if outcome == "error":
            path.with_suffix.return_value.write_text.side_effect = OSError("disk full")
        task = {"cancel": outcome == "cancelled"}
        with patch.object(datasets, "_image_path", return_value=path), \
             patch.object(manager, "caption_image", new_callable=AsyncMock, return_value="caption"), \
             patch.object(datasets.events, "publish") as publish:
            await datasets._autocaption_worker("test", {}, [{"file": "photo.png"}], task)
            terminal = [c.args[0] for c in publish.call_args_list if c.args[0]["status"] != "running"]
            assert len(terminal) == 1 and terminal[0]["status"] == outcome
            if outcome == "error":
                assert terminal[0]["detail"] == "disk full" and terminal[0]["file"] == "photo.png"


asyncio.run(main())
print("PASS captioner startup error, retry delay, and auto-caption terminal outcomes")
