"""Exercise bulk caption traits and the auto-caption worker without model weights."""
import asyncio
import sys
import tempfile
from pathlib import Path
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend import auth, datasets
from runners.captioner import CAPTION_PROMPT

app = FastAPI()
app.include_router(datasets.router)
app.dependency_overrides[auth.require_auth] = lambda: None
client = TestClient(app)
with tempfile.TemporaryDirectory() as tmp, patch.object(datasets, "DATASETS_DIR", Path(tmp)):
    ds_id = client.post("/api/datasets", json={"name": "Portraits"}).json()["id"]
    url = "/api/datasets/" + ds_id
    images = datasets.images_dir(ds_id)
    for name in ["front", "rear"]:
        (images / (name + ".png")).touch()
    front = images / "front.txt"
    front.write_text("A person in a sweater.")
    def apply(eye_colour, hair):
        response = client.put(url + "/caption-traits", json={"eye_colour": eye_colour, "hair": hair})
        response.raise_for_status()
        return response.json()["changed"]

    assert apply("hazel", "short brown hair") == 1
    assert front.read_text() == "A person in a sweater.\nhazel eyes, short brown hair"
    assert apply("hazel", "short brown hair") == 0
    assert not (images / "rear.txt").exists()
    assert apply("green eyes", "curly black") == 1
    client.put(url + "/trigger", json={"trigger_word": "p3rson"}).raise_for_status()
    meta = datasets.get_dataset(ds_id)
    assert meta["caption_traits"]["eye_colour"] == "green eyes"
    with patch.object(datasets.captioner_manager, "caption_image", AsyncMock(return_value="A person walking.")):
        asyncio.run(datasets._autocaption_worker(ds_id, meta, [{"file": "rear.png"}], {"cancel": False}))
    assert (images / "rear.txt").read_text() == "p3rson, A person walking.\ngreen eyes, curly black hair"
    assert apply("", "") == 2
    assert front.read_text() == "A person in a sweater."
assert "Which garments are clearly visible?" in CAPTION_PROMPT and "Omit all descriptions of eyes and hair" in CAPTION_PROMPT
print("PASS bulk add, repeat, replace, clear, trigger and future auto-captions")
