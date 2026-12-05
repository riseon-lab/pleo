"""Generated dataset imports publish once, with trainer-compatible captions."""
import io
import json
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend import auth, datasets

app = FastAPI()
app.include_router(datasets.router)
app.dependency_overrides[auth.require_auth] = lambda: None
client = TestClient(app)
buf = io.BytesIO()
Image.new("RGB", (64, 96)).save(buf, format="PNG")
png = buf.getvalue()
shot = dict(number=2, job_id="job2", model_id="qwen-image-2.1", prompt="Headshot. Preserve identity.",
            caption="Headshot.", title="Left 45°", width=64, height=96, seed=42, steps=40, cfg=1,
            negative_prompt="motion blur", loras=[{"file": "portrait.safetensors", "strength": 0.7}])
manifest = dict(name="Test character", reference="sheet.png", shots=[shot])
with tempfile.TemporaryDirectory() as tmp, patch.object(datasets, "DATASETS_DIR", Path(tmp)), \
        patch.object(datasets.moderation, "is_enabled", return_value=False):
    url = "/api/datasets/generated/" + str(uuid4())

    def save(content=png, payload=manifest, endpoint=url):
        return client.post(endpoint, data={"manifest": json.dumps(payload)},
                           files=[("image", ("out.png", content, "image/png"))])

    assert save(b"bad").status_code == 400
    assert not client.get("/api/datasets").json()["datasets"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: save(), range(2)))
    assert all(r.status_code == 200 for r in responses), [r.text for r in responses]
    ds_id = responses[0].json()["id"]
    assert save().json()["id"] == ds_id
    assert len(client.get("/api/datasets").json()["datasets"]) == 1
    ds = client.get("/api/datasets/" + ds_id).json()
    assert ds["count"] == ds["captioned"] == 1
    item, = ds["items"]
    assert item["file"] == "shot-02.png" and item["caption"] == shot["caption"]
    assert item["generation"]["seed"] == 42 and item["generation"]["prompt"] == shot["prompt"]
    assert item["generation"]["negative_prompt"] == shot["negative_prompt"]
    assert item["generation"]["loras"] == shot["loras"]
    assert client.get(f'/api/datasets/{ds_id}/images/{item["file"]}').content == png
    lora_manifest = dict(name="LoRA only", shots=[{**shot, "caption": "Headshot with HAZEL EYES."}],
                         caption_traits={"eye_colour": "hazel", "hair": "dark brown"})
    response = save(payload=lora_manifest, endpoint="/api/datasets/generated/" + str(uuid4()))
    response.raise_for_status()
    dataset = client.get("/api/datasets/" + response.json()["id"]).json()
    assert dataset["reference"] is None
    assert dataset["caption_traits"] == lora_manifest["caption_traits"]
    assert dataset["items"][0]["caption"] == "Headshot with HAZEL EYES.\ndark brown hair"
print("PASS atomic import, concurrent retries, image bytes, captions, generation metadata")

with tempfile.TemporaryDirectory() as tmp, patch.object(datasets, "DATASETS_DIR", Path(tmp)), \
        patch.object(datasets.moderation, "is_enabled", return_value=False):
    url = "/api/datasets/generated/" + str(uuid4())
    assert client.put(url + "/image", content=b"bad").status_code == 400
    digest = client.put(url + "/image", content=png).json()["image"]
    shots = [{**shot, "number": i, "job_id": str(i)} for i in range(1, 21)]
    batch = {**manifest, "shots": shots, "images": [digest] * 20}
    assert client.post(url + "/finish", json={**batch, "images": [digest] * 19 + ["0" * 64]}).status_code == 409
    assert client.get("/api/datasets").json()["datasets"] == []
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: client.post(url + "/finish", json=batch), range(2)))
    assert all(r.status_code == 200 for r in responses), [r.text for r in responses]
    assert client.put(url + "/image", content=png).json() == {"saved": True}
    saved, = client.get("/api/datasets").json()["datasets"]
    assert saved["count"] == saved["captioned"] == 20
    assert len(list(Path(tmp).iterdir())) == 1
print("PASS individual uploads, interrupted publish, concurrent retries, and complete 20-shot dataset")
