# Pleo

Create opens with an editable prompt for Qwen Image 2.1. Car studio has its own
sidebar entry, prompt, camera and vehicle settings, reference image and LoRA stack.
Upload a reference or choose one from the Library to edit it. Both workspaces
use the same generation queue and encrypted asset library. Prompts and settings
are saved in the current browser; selected references stay in memory until reload.

The dark interface uses red accents, rounded panels and locally bundled Inter.
On phones, Menu opens the workspace navigation.

The generation viewer has a subtle blue motion effect while working. Click
**Enlarge preview** (or the live image) to watch it in a larger view; **Stop
generation** is available in both views. Stopping retains the last preview for
inspection without saving a final result. Returning to Create restores the
active job's latest preview. Motion effects respect reduced-motion preferences.

Lightweight local model loader & runner for RunPod. FastAPI backend + vanilla
JS frontend on port **3000**, per-model venv isolation, browser-side (E2E)
encryption of assets and API keys. See `plan.md` for the full spec.

## Local development (no GPU needed)

```bash
pip install -r requirements.txt
python -m backend.main          # http://localhost:3000
```

On macOS/Windows the app starts in **mock mode** (`PLEO_MOCK=1` by default off
Linux): the runner synthesizes images so every flow — auth, queue, streaming
previews, encrypted assets, LoRA management — works without CUDA.

## RunPod

The image is **linux/amd64 only** (CUDA). On a Mac, cross-build with buildx —
or build on any linux box / CI and push to a registry:

```bash
docker buildx build --platform linux/amd64 -t <registry>/pleo:latest --push .
```

Run (RunPod template or locally on a linux GPU host):

```bash
docker run --gpus all -p 3000:3000 -v /your/volume:/workspace \
  -e PLEO_REPO=https://github.com/riseon-lab/pleo.git <registry>/pleo:latest
```

- Code is cloned/pulled from git at boot (and via Settings → Pull latest code),
  so image rebuilds are only needed when CUDA/torch change. If the repo is
  private, use `PLEO_REPO=https://<token>@github.com/riseon-lab/pleo.git`.
- All persistent data (weights cache, venvs, encrypted assets, LoRAs,
  datasets, training runs) lives under `/workspace/pleo-data`.
- For real LoRA training, create the trainer environment and install ai-toolkit
  from the Training page. The installer checks out the revision compatible with
  the container's Python and Torch stack.

## Security model

- Password → PBKDF2 (600k) → HKDF → separate **encryption key** (never leaves
  the browser, non-extractable, kept in IndexedDB) and **auth key** (server
  stores only a salted hash).
- Assets and API keys are encrypted in a Web Worker before upload; the server
  stores ciphertext only. Generated images are handed to the browser through a
  transient in-memory outbox, encrypted client-side, then uploaded.
- No password reset endpoint by design. To wipe: `python -m backend.reset_account`.

## Repo ids

Model repo ids live in `models.json` — edit freely; no code changes needed.

**Qwen Image 2.1** uses the official
[Qwen/Qwen-Image-2.1](https://huggingface.co/Qwen/Qwen-Image-2.1) checkpoint,
with its own Python 3.11+ environment. Defaults are 40 steps and CFG 1;
model CPU offload reduces GPU memory use. A single optional reference image
enables editing, including transparent PNG inputs and outputs. LoRA stacking
requires adapters built for 2.1; older Qwen adapters are not interchangeable.
The Training page supports new character/style LoRAs using the existing pinned
ai-toolkit revision, which already contains the `qwen_image_2` architecture.
Training uses its Comfy-Org weight source and convrot8 quantization for the
24/48 GB profiles; 80 GB+ disables quantization. Existing datasets/captions can
be reused, but 2512 LoRAs need retraining. The generator converts the trainer's
fused gate/up adapter layout when loading those checkpoints. The compatibility
pin and the older trainer environment are unchanged. This checkpoint uses the
Qwen Research License.

Qwen 2.1 live previews use the MIT-licensed
[TAEQI2.1-Tinier decoder](https://huggingface.co/madebyollin/taeqi2_1)
on CPU, with an 8.2 MB download cached on first model load. Preview images are
approximate and capped at 384 pixels; they update at the first step, every
fourth step, and the last step. This keeps the full VAE offloaded during
sampling. If the decoder cannot load, generation continues with progress and
an explicit preview-unavailable message. Live frames stay in memory and are
discarded when the job finishes; they are not stored in history or assets.

## Data Studio & Training

- **Data Studio**: datasets of images + caption sidecars (`img.png` +
  `img.txt`). Upload, import decrypted assets, or pull from an HF dataset
  repo. Auto-caption with the Qwen2.5-VL captioner (own venv/runner; mock
  captions locally). Trigger words are saved per dataset and auto-prepended.
  ⚠ Dataset images are plaintext on the volume — training needs raw pixels.
- **Training**: LoRA jobs on Qwen Image 2.1 via
  [ostris/ai-toolkit](https://github.com/ostris/ai-toolkit) (mock-simulated
  locally). Checkpoints every 250, 500, or 1000 steps plus manual "save now";
  sample images per checkpoint from separate prompt boxes; ETA and
  cost from your RunPod $/hr; optional push to HF on completion; checkpoints
  promote straight into the LoRA library.
- A starting job **stages its dataset** into `data/training/<job_id>/dataset`
  (hardlinks — free on the same volume). The run reads only that copy, so
  editing or deleting the dataset in Data Studio mid-run can't break it, and
  ai-toolkit's latent cache lands in the job dir instead of your dataset.
  Finished jobs get a **Discard staged data** button (keeps checkpoints,
  samples and logs); deleting the job removes everything anyway.
- LoRAs in the library can be **pushed to a Hugging Face repo** from the Local
  tab (repo id + private toggle; creates the repo if needed). Needs a
  write-scoped HF token in Settings — sent transiently, never stored server-side.

## Moderation

Settings → Content moderation toggles a local ONNX classifier. Use the
one-click **Install classifier** button (downloads
`AdamCodd/vit-base-nsfw-detector`, ~330 MB, into `data/moderation/`).
Fail-closed: enabled without a working classifier blocks saves rather than
skipping the check.

### Character LoRA datasets

In **Data Studio → Generate a character dataset**, choose a Qwen Image 2.1 character LoRA, an optional reference photo or sheet from your device or Assets, or both. Set optional hair and eye colours to guide generation and add the same traits to saved captions. Edit the 20 shot prompts and dimensions, then generate the sequence. Each shot uses the shared LoRA and the original reference when selected. Qwen Image 2.1 accepts the preset sizes of 1440×1440, 1072×1920 and 1920×1072 on its 16-pixel grid.

Keep the tab open until you save. You can cancel the active shot, retry individual failures, or generate the remaining shots. Review each output, edit its caption and uncheck unwanted shots. **Create Dataset** saves your selection in Data Studio with training captions and shot details. Before upgrading an existing installation, install the updated backend requirements (including `python-multipart`) or rebuild the container.
