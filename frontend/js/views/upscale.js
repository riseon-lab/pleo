// Upscale view: standalone SeedVR2 image & video upscaler with
// interactive Before/After comparison slider and E2E encrypted Library save.
import { api, apiBlob, onEvent } from '../api.js';
import { encryptBytes, encryptJSON } from '../crypto.js';
import { h, clear, toast, modal, confirmModal, fmtBytes, lightbox } from '../ui.js';
import { getApiKeys } from './settings.js';
import { decryptedAssetURL, assetMime } from './assets.js';

const RESOLUTIONS = [
  { value: 1080, label: '1080p (FHD short side)' },
  { value: 1440, label: '1440p (2K · recommended)' },
  { value: 2160, label: '2160p (4K short side)' },
];

const COLOR_MODES = [
  { value: 'lab', label: 'LAB (recommended)' },
  { value: 'wavelet', label: 'Wavelet' },
  { value: 'none', label: 'None' },
];

const VIDEO_BATCHES = [
  { value: 5, label: '5 frames (fastest / safest VRAM)' },
  { value: 9, label: '9 frames (balanced)' },
  { value: 13, label: '13 frames (smoother motion)' },
  { value: 17, label: '17 frames (max temporal consistency)' },
];

const FPS_OPTIONS = [
  { value: 0, label: 'Keep original' },
  { value: 24, label: '24 fps (cinematic)' },
  { value: 30, label: '30 fps (recommended)' },
  { value: 48, label: '48 fps' },
  { value: 60, label: '60 fps (ultra smooth)' },
];

const ACCEPTED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'video/mp4']);

function inferMime(file) {
  if (ACCEPTED_MIMES.has(file.type)) return file.type;
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.mp4')) return 'video/mp4';
  return '';
}

function decodeMetaHeader(b64) {
  if (!b64) return {};
  try {
    const bin = atob(b64);
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return {};
  }
}

function probeImageDims(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve({ width: null, height: null });
    img.src = url;
  });
}

function probeVideoDims(url) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.onloadedmetadata = () => resolve({ width: v.videoWidth || null, height: v.videoHeight || null });
    v.onerror = () => resolve({ width: null, height: null });
    v.src = url;
  });
}

export async function render(root) {
  let disposed = false;
  let status = await api('/api/upscale/status');
  let source = null; // { bytes: ArrayBuffer, mime, name, url, ownedUrl, width, height }
  let result = null; // { url, mime, width, height, meta, savedAssetId }
  let viewMode = 'slider'; // 'slider' | 'after' | 'before'
  let splitPct = 50;
  let activeJob = status.job || null;
  const collectedResults = new Set();

  function clearSource() {
    if (source?.ownedUrl && source.url) URL.revokeObjectURL(source.url);
    source = null;
  }

  function clearResult() {
    if (result?.url) URL.revokeObjectURL(result.url);
    result = null;
  }

  // ---------------- Setup & Models card ----------------

  const setupBadge = h('span', { class: 'badge' }, '…');
  const setupBody = h('div', { class: 'upscale-setup-body' });
  const setupDetails = h('details', { class: 'card upscale-setup' },
    h('summary', { class: 'upscale-setup-summary' },
      h('span', { class: 'upscale-setup-title' }, 'SeedVR2 setup & checkpoints'),
      setupBadge),
    setupBody);

  let setupAutoOpened = false;

  function isSetupReady(st) {
    if (st.mock) return true;
    return st.env === 'ready' && !!st.runtime?.present && st.models.some(m => m.ready);
  }

  function renderSetup() {
    clear(setupBody);
    const ready = isSetupReady(status);
    if (!setupAutoOpened) {
      setupAutoOpened = true;
      setupDetails.open = !ready;
    }

    if (status.mock) {
      setupBadge.textContent = 'mock mode';
      setupBadge.className = 'badge warn';
      setupBody.append(h('p', { class: 'muted' },
        'Running in mock mode: images use fast LANCZOS upscaling and videos pass through without a GPU. On your Runpod pod this panel installs the isolated SeedVR2 venv, runtime, and weights.'));
      return;
    }

    const envSt = status.env;
    const rt = status.runtime || { status: 'idle', present: false, detail: '' };
    const dl = status.download || { status: 'idle', file: null, progress: 0, detail: '' };
    const envBusy = envSt === 'creating' || envSt === 'installing';
    const rtBusy = rt.status === 'cloning' || rt.status === 'installing';
    const dlBusy = dl.status === 'downloading';

    setupBadge.textContent = ready ? 'Ready' : (envBusy || rtBusy || dlBusy) ? 'Installing…' : 'Setup required';
    setupBadge.className = `badge ${ready ? 'ok' : (envBusy || rtBusy || dlBusy) ? 'busy' : 'warn'}`;

    // Step 1: Env
    const envBadge = h('span', {
      class: `badge ${envSt === 'ready' ? 'ok' : envBusy ? 'busy' : envSt === 'error' ? 'err' : ''}`,
    }, `1. Env · ${envSt}`);
    const createEnvBtn = h('button', {
      class: 'btn small ghost',
      disabled: envBusy,
      onclick: async () => {
        createEnvBtn.disabled = true;
        try {
          if (envSt === 'error') await api('/api/envs/upscaler', { method: 'DELETE' });
          await api('/api/envs/upscaler/create', { method: 'POST' });
          toast('SeedVR2 environment install started');
        } catch (e) { toast(e.message, 'error'); }
        await refreshStatus();
      },
    }, envBusy ? 'Installing…' : envSt === 'error' ? 'Retry env' : 'Create env');
    const delEnvBtn = h('button', {
      class: 'btn small danger',
      onclick: async () => {
        if (!await confirmModal('Delete SeedVR2 env', 'Remove the SeedVR2 virtual environment from disk?')) return;
        try { await api('/api/envs/upscaler', { method: 'DELETE' }); toast('SeedVR2 env deleted', 'success'); }
        catch (e) { toast(e.message, 'error'); }
        await refreshStatus();
      },
    }, 'Delete env');

    // Step 2: Runtime
    const rtBadge = h('span', {
      class: `badge ${rt.present ? 'ok' : rtBusy ? 'busy' : rt.status === 'error' ? 'err' : 'warn'}`,
    }, `2. Runtime · ${rtBusy ? rt.status + '…' : rt.present ? 'ready' : rt.status === 'error' ? 'error' : 'missing'}`);
    const installRtBtn = h('button', {
      class: 'btn small ghost',
      disabled: rtBusy || envSt !== 'ready',
      onclick: async () => {
        installRtBtn.disabled = true;
        try {
          await api('/api/upscale/runtime/install', { method: 'POST' });
          toast('Installing SeedVR2 runtime…');
        } catch (e) { toast(e.message, 'error'); }
        await refreshStatus();
      },
    }, rtBusy ? 'Cloning…' : rt.present ? 'Verify runtime' : 'Install runtime');

    setupBody.append(
      h('p', { class: 'muted', style: 'margin:0 0 12px' },
        'One-time setup on this pod: create the isolated SeedVR2 venv, clone the pinned runtime, and download at least one checkpoint (VAE is fetched automatically alongside your first checkpoint).'),
      h('div', { class: 'upscale-setup-row' },
        envBadge,
        envSt !== 'ready' ? createEnvBtn : null,
        (envSt === 'ready' || envSt === 'error') ? delEnvBtn : null),
      h('div', { class: 'upscale-setup-row' },
        rtBadge,
        installRtBtn,
        rt.detail ? h('span', { class: 'muted' }, rt.detail) : null),
    );

    // Step 3: Models
    const modelList = h('div', { class: 'upscale-model-list' });
    for (const m of status.models) {
      const isThisDl = dlBusy && dl.file === m.file;
      const mBadge = h('span', {
        class: `badge ${m.ready ? 'ok' : isThisDl ? 'busy' : ''}`,
      }, m.ready ? 'Downloaded' : isThisDl ? `${Math.round(dl.progress || 0)}%` : fmtBytes(m.size));

      const dlBtn = h('button', {
        class: 'btn small ghost',
        disabled: dlBusy,
        onclick: async () => {
          dlBtn.disabled = true;
          try {
            const keys = getApiKeys();
            await api('/api/upscale/models/download', {
              method: 'POST',
              body: { model: m.file, hf_key: keys.hf || null },
            });
            toast(`Downloading ${m.label}…`);
          } catch (e) { toast(e.message, 'error'); }
          await refreshStatus();
        },
      }, isThisDl ? 'Downloading…' : 'Download');

      const delBtn = h('button', {
        class: 'btn small danger',
        disabled: isThisDl,
        onclick: async () => {
          if (!await confirmModal('Delete checkpoint', `Remove ${m.file} from disk?`)) return;
          try {
            await api(`/api/upscale/models/${encodeURIComponent(m.file)}`, { method: 'DELETE' });
            toast('Checkpoint removed', 'success');
          } catch (e) { toast(e.message, 'error'); }
          await refreshStatus();
        },
      }, 'Delete');

      modelList.append(h('div', { class: 'upscale-model-row' },
        h('div', { class: 'upscale-model-info' },
          h('strong', {}, m.label),
          h('span', { class: 'muted' }, m.file)),
        h('div', { class: 'row gap' },
          mBadge,
          !m.ready ? dlBtn : null,
          m.present ? delBtn : null)));
    }

    if (status.rife) {
      const r = status.rife;
      const isRifeDl = dlBusy && dl.file === r.file;
      const rBadge = h('span', {
        class: `badge ${r.ready ? 'ok' : isRifeDl ? 'busy' : ''}`,
      }, r.ready ? 'Downloaded' : isRifeDl ? `${Math.round(dl.progress || 0)}%` : fmtBytes(r.size));
      const rDlBtn = h('button', {
        class: 'btn small ghost',
        disabled: dlBusy,
        onclick: async () => {
          rDlBtn.disabled = true;
          try {
            const keys = getApiKeys();
            await api('/api/upscale/rife/download', {
              method: 'POST',
              body: { hf_key: keys.hf || null },
            });
            toast('Downloading RIFE v4.26 (22 MB)…');
          } catch (e) { toast(e.message, 'error'); }
          await refreshStatus();
        },
      }, isRifeDl ? 'Downloading…' : 'Download');
      const rDelBtn = h('button', {
        class: 'btn small danger',
        disabled: isRifeDl,
        onclick: async () => {
          if (!await confirmModal('Delete RIFE weights', `Remove ${r.file} from disk?`)) return;
          try {
            await api('/api/upscale/rife', { method: 'DELETE' });
            toast('RIFE weights removed', 'success');
          } catch (e) { toast(e.message, 'error'); }
          await refreshStatus();
        },
      }, 'Delete');
      modelList.append(h('div', { class: 'upscale-model-row' },
        h('div', { class: 'upscale-model-info' },
          h('strong', {}, r.label),
          h('span', { class: 'muted' }, `${r.file} · auto-downloads on first FPS boost if missing`)),
        h('div', { class: 'row gap' },
          rBadge,
          !r.ready ? rDlBtn : null,
          r.present ? rDelBtn : null)));
    }

    setupBody.append(modelList);

    if (dlBusy || (dl.status === 'error' && dl.detail)) {
      setupBody.append(h('p', {
        class: 'muted',
        style: `margin:10px 0 0;${dl.status === 'error' ? 'color:var(--danger)' : ''}`,
      }, dl.detail || 'Downloading…'));
    }
  }

  // ---------------- Left controls panel ----------------

  const fileInput = h('input', {
    type: 'file',
    accept: '.png,.jpg,.jpeg,.webp,.mp4,image/png,image/jpeg,image/webp,video/mp4',
    style: 'display:none',
    onchange: () => { if (fileInput.files?.[0]) loadLocalFile(fileInput.files[0]); fileInput.value = ''; },
  });

  const dropPreview = h('div', { class: 'upscale-drop-inner' });
  const dropZone = h('div', {
    class: 'upscale-drop',
    tabindex: '0',
    role: 'button',
    'aria-label': 'Drop an image or MP4 video, or click to browse',
    onclick: () => fileInput.click(),
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } },
    ondragover: (e) => { e.preventDefault(); dropZone.classList.add('dragover'); },
    ondragleave: () => dropZone.classList.remove('dragover'),
    ondrop: (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
      const f = e.dataTransfer?.files?.[0];
      if (f) loadLocalFile(f);
    },
  }, dropPreview);

  const chooseLibBtn = h('button', { type: 'button', class: 'btn small ghost', onclick: openLibraryPicker }, 'Choose from Library');
  const uploadBtn = h('button', { type: 'button', class: 'btn small ghost', onclick: () => fileInput.click() }, 'Upload file');
  const clearSrcBtn = h('button', {
    type: 'button', class: 'btn small ghost', hidden: true,
    onclick: () => { clearSource(); clearResult(); renderSource(); renderViewer(); syncRunButton(); },
  }, 'Clear');

  const modelSel = h('select', {});
  const modelField = h('label', { class: 'field' },
    h('span', {}, 'SeedVR2 model'),
    modelSel);

  const resSel = h('select', {});
  const colorSel = h('select', {}, COLOR_MODES.map(c =>
    h('option', { value: c.value, selected: c.value === 'lab' }, c.label)));
  const colorField = h('label', { class: 'field' },
    h('span', {}, 'Color correction'),
    colorSel);

  const fpsSel = h('select', {}, FPS_OPTIONS.map(f =>
    h('option', { value: String(f.value), selected: f.value === 0 }, f.label)));
  const fpsField = h('label', { class: 'field', hidden: true },
    h('span', {}, 'Frame rate boost (RIFE v4.26)'),
    fpsSel,
    h('span', { class: 'muted' }, 'Runs after SeedVR2 (or standalone if resolution is set to Keep original).'));

  const seedInput = h('input', { type: 'number', value: '42', min: '0', max: '2147483647' });
  const randSeedBtn = h('button', {
    type: 'button', class: 'btn small ghost',
    onclick: () => { seedInput.value = String(Math.floor(Math.random() * 1000000)); },
  }, 'Random');
  const seedField = h('div', { class: 'field' },
    h('span', {}, 'Seed'),
    h('div', { class: 'row gap' },
      seedInput,
      randSeedBtn));

  const batchSel = h('select', {}, VIDEO_BATCHES.map(b =>
    h('option', { value: String(b.value), selected: b.value === 5 }, b.label)));
  const batchField = h('label', { class: 'field', hidden: true },
    h('span', {}, 'Video temporal batch'),
    batchSel,
    h('span', { class: 'muted' }, 'Larger batches smooth motion across more frames but use more VRAM.'));

  const runBtn = h('button', { type: 'button', class: 'btn upscale-run-btn', onclick: startUpscale }, 'Upscale');
  const cancelBtn = h('button', { type: 'button', class: 'btn danger', hidden: true, onclick: cancelUpscale }, 'Stop');

  function populateResSelect(isVideo) {
    const prev = resSel.value || '1440';
    clear(resSel);
    if (isVideo) {
      resSel.append(h('option', { value: '0' }, 'Keep original (FPS boost only)'));
    }
    for (const r of RESOLUTIONS) {
      resSel.append(h('option', { value: String(r.value) }, r.label));
    }
    if (isVideo && prev === '0') resSel.value = '0';
    else if (RESOLUTIONS.some(r => String(r.value) === prev)) resSel.value = prev;
    else resSel.value = '1440';
  }
  populateResSelect(false);

  function syncFieldVisibility() {
    const isVideo = source?.mime === 'video/mp4';
    const fpsOnly = isVideo && resSel.value === '0';
    fpsField.hidden = !isVideo;
    modelField.hidden = fpsOnly;
    colorField.hidden = fpsOnly;
    seedField.hidden = fpsOnly;
    batchField.hidden = !isVideo || fpsOnly;
  }

  resSel.onchange = () => {
    if (source?.mime === 'video/mp4' && resSel.value === '0' && fpsSel.value === '0') {
      fpsSel.value = '30';
    }
    syncFieldVisibility();
    syncRunButton();
  };
  fpsSel.onchange = () => {
    if (source?.mime === 'video/mp4' && resSel.value === '0' && fpsSel.value === '0') {
      resSel.value = '1440';
    }
    syncFieldVisibility();
    syncRunButton();
  };

  const controlsCard = h('div', { class: 'orbit-controls upscale-controls' },
    h('div', { class: 'field' },
      h('span', {}, 'Source image or video'),
      dropZone,
      fileInput,
      h('div', { class: 'row gap', style: 'margin-top:8px' }, chooseLibBtn, uploadBtn, clearSrcBtn)),
    modelField,
    h('div', { class: 'upscale-grid2' },
      h('label', { class: 'field' },
        h('span', {}, 'Target resolution'),
        resSel),
      colorField),
    fpsField,
    seedField,
    batchField,
    h('div', { class: 'row gap', style: 'margin-top:16px' }, runBtn, cancelBtn),
    h('p', { class: 'muted', style: 'margin:10px 0 0' },
      'Finished results are encrypted in your browser and automatically saved to Library. Running SeedVR2/RIFE temporarily unloads any active generation model to free VRAM.'));

  function populateModelSelect() {
    const prev = modelSel.value;
    clear(modelSel);
    for (const m of status.models) {
      const suffix = !status.mock && !m.ready ? ' (not downloaded)' : '';
      modelSel.append(h('option', { value: m.file }, m.label + suffix));
    }
    if (prev && status.models.some(m => m.file === prev)) {
      modelSel.value = prev;
    } else {
      const readyFirst = status.models.find(m => m.ready) || status.models[0];
      if (readyFirst) modelSel.value = readyFirst.file;
    }
    modelSel.onchange = syncRunButton;
  }

  function renderSource() {
    clear(dropPreview);
    clearSrcBtn.hidden = !source;
    const isVideo = source?.mime === 'video/mp4';
    populateResSelect(isVideo);
    if (!isVideo) fpsSel.value = '0';
    syncFieldVisibility();

    if (!source) {
      dropPreview.append(
        h('div', { class: 'upscale-drop-empty' },
          h('strong', {}, 'Drop an image or MP4 here'),
          h('span', { class: 'muted' }, 'PNG, JPEG, WebP, or MP4 · click to browse or pick from Library')));
      return;
    }

    const media = isVideo
      ? h('video', { src: source.url, muted: true, playsinline: true, preload: 'metadata', class: 'upscale-src-thumb' })
      : h('img', { src: source.url, alt: 'Source preview', class: 'upscale-src-thumb' });
    const dims = source.width && source.height ? `${source.width} × ${source.height}` : (isVideo ? 'MP4 video' : 'Image');
    dropPreview.append(
      media,
      h('div', { class: 'upscale-src-meta' },
        h('strong', {}, source.name || (isVideo ? 'Video' : 'Image')),
        h('span', { class: 'muted' }, `${dims} · ${fmtBytes(source.bytes.byteLength)}`)));
  }

  async function setSourceData({ bytes, mime, name, url = null, ownedUrl = true }) {
    clearSource();
    clearResult();
    const objUrl = url || URL.createObjectURL(new Blob([bytes], { type: mime }));
    const dims = mime.startsWith('video/') ? await probeVideoDims(objUrl) : await probeImageDims(objUrl);
    if (disposed) { if (ownedUrl) URL.revokeObjectURL(objUrl); return; }
    source = { bytes, mime, name, url: objUrl, ownedUrl, width: dims.width, height: dims.height };
    viewMode = 'slider';
    splitPct = 50;
    renderSource();
    renderViewer();
    syncRunButton();
  }

  async function loadLocalFile(file) {
    const mime = inferMime(file);
    if (!mime) {
      toast('Unsupported file type — use PNG, JPEG, WebP, or MP4', 'error');
      return;
    }
    try {
      const bytes = await file.arrayBuffer();
      await setSourceData({ bytes, mime, name: file.name, ownedUrl: true });
    } catch (e) {
      toast(`Failed to read file: ${e.message}`, 'error');
    }
  }

  async function openLibraryPicker() {
    let assets = [];
    try {
      assets = (await api('/api/assets')).assets || [];
    } catch (e) {
      toast(`Could not load Library: ${e.message}`, 'error');
      return;
    }
    let filter = 'all';
    const grid = h('div', { class: 'asset-grid upscale-picker-grid' });
    const tabs = h('div', { class: 'tabs', style: 'margin-bottom:12px' },
      ['all', 'generated', 'reference'].map(t =>
        h('button', {
          class: `tab${t === filter ? ' active' : ''}`,
          onclick: (e) => {
            filter = t;
            tabs.querySelectorAll('.tab').forEach(el => el.classList.toggle('active', el === e.target));
            draw();
          },
        }, t[0].toUpperCase() + t.slice(1))));

    const body = h('div', {}, tabs, grid);
    const m = modal('Choose from Library', body, { wide: true });

    function draw() {
      clear(grid);
      const shown = assets.filter(a => {
        const mime = assetMime(a);
        return ACCEPTED_MIMES.has(mime) && (filter === 'all' || a.kind === filter);
      });
      if (!shown.length) {
        grid.append(h('p', { class: 'muted' }, 'No matching images or videos in your Library.'));
        return;
      }
      for (const a of shown) {
        const mime = assetMime(a);
        const isVideo = mime.startsWith('video/');
        const media = isVideo
          ? h('video', { muted: true, playsinline: true, preload: 'metadata' })
          : h('img', { alt: a.kind, loading: 'lazy' });
        const tile = h('button', {
          type: 'button',
          class: 'asset-tile upscale-picker-tile',
          onclick: async () => {
            tile.disabled = true;
            try {
              const url = await decryptedAssetURL(a.id, mime);
              const bytes = await (await fetch(url)).arrayBuffer();
              m.close();
              await setSourceData({
                bytes, mime, name: `Library · ${a.id.slice(0, 8)}`,
                url, ownedUrl: false, // managed by assets.js cache
              });
            } catch (e) {
              toast(`Could not load asset: ${e.message}`, 'error');
              tile.disabled = false;
            }
          },
        }, media, h('span', { class: `badge tag ${a.kind === 'generated' ? 'ok' : ''}` }, `${a.kind}${isVideo ? ' · video' : ''}`));
        decryptedAssetURL(a.id, mime).then(url => { media.src = url; }).catch(() => tile.classList.add('broken'));
        grid.append(tile);
      }
    }
    draw();
  }

  // ---------------- Right viewer panel ----------------

  const viewerStage = h('div', { class: 'upscale-stage' });
  const viewerBar = h('div', { class: 'upscale-viewer-bar' });
  const statusLine = h('div', { class: 'upscale-status-line muted' }, 'Select an image or MP4 video to upscale.');
  const viewerCard = h('div', { class: 'studio-viewer upscale-viewer' },
    viewerStage,
    viewerBar,
    statusLine);

  function downloadResult() {
    if (!result) return;
    const ext = result.mime === 'video/mp4' ? 'mp4' : 'png';
    const base = (source?.name || 'seedvr2-upscale').replace(/\.[^.]+$/, '');
    const a = h('a', { href: result.url, download: `${base}-upscaled.${ext}` });
    document.body.append(a);
    a.click();
    a.remove();
  }

  function renderCompareSlider() {
    const beforeImg = h('img', { src: source.url, alt: 'Original (before)', class: 'compare-img', draggable: false });
    const afterImg = h('img', { src: result.url, alt: 'Upscaled (after)', class: 'compare-img', draggable: false });
    const afterLayer = h('div', { class: 'compare-after-layer' }, afterImg);
    const divider = h('div', { class: 'compare-divider' },
      h('div', { class: 'compare-handle', 'aria-hidden': 'true' }, '◀ ▶'));
    const range = h('input', {
      type: 'range', min: '0', max: '100', value: String(splitPct), step: '0.5',
      class: 'compare-range',
      'aria-label': 'Before and after comparison slider',
    });

    const beforeLabel = source.width && source.height ? `Before · ${source.width}×${source.height}` : 'Before';
    const afterLabel = result.width && result.height ? `After · ${result.width}×${result.height}` : 'After';

    const frame = h('div', { class: 'compare-stage', style: `--split:${splitPct}%` },
      beforeImg,
      afterLayer,
      divider,
      h('span', { class: 'compare-pill compare-pill-left' }, afterLabel),
      h('span', { class: 'compare-pill compare-pill-right' }, beforeLabel),
      range);

    function applySplit(pct) {
      splitPct = Math.max(0, Math.min(100, pct));
      frame.style.setProperty('--split', `${splitPct}%`);
      range.value = String(splitPct);
    }
    range.oninput = () => applySplit(Number(range.value));

    return frame;
  }

  function renderViewer() {
    clear(viewerStage);
    clear(viewerBar);
    const busy = activeJob && (activeJob.status === 'starting' || activeJob.status === 'running');

    if (result) {
      const isVideo = result.mime === 'video/mp4';
      const hasBefore = Boolean(source && source.mime.startsWith('video/') === isVideo);

      if (isVideo) {
        if (viewMode === 'slider' && hasBefore) {
          viewerStage.append(h('div', { class: 'upscale-video-compare' },
            h('div', { class: 'upscale-video-pane' },
              h('span', { class: 'compare-pill' }, 'Before'),
              h('video', { src: source.url, controls: true, loop: true, playsinline: true })),
            h('div', { class: 'upscale-video-pane' },
              h('span', { class: 'compare-pill' }, (result.meta?.target_fps || activeJob?.target_fps) ? `After · ${result.meta?.target_fps || activeJob?.target_fps} fps` : 'After'),
              h('video', { src: result.url, controls: true, loop: true, playsinline: true }))));
        } else {
          const shownUrl = viewMode === 'before' && hasBefore ? source.url : result.url;
          viewerStage.append(h('video', {
            src: shownUrl, controls: true, loop: true, playsinline: true, class: 'upscale-single-media',
          }));
        }
      } else {
        if (viewMode === 'slider' && hasBefore) {
          viewerStage.append(renderCompareSlider());
        } else {
          const shownUrl = viewMode === 'before' && hasBefore ? source.url : result.url;
          const img = h('img', {
            src: shownUrl,
            alt: viewMode === 'before' ? 'Original image' : 'Upscaled image',
            class: 'upscale-single-media',
            style: 'cursor:zoom-in',
            onclick: () => lightbox(shownUrl, { mime: result.mime }),
          });
          viewerStage.append(img);
        }
      }

      if (hasBefore) {
        const modeTabs = h('div', { class: 'upscale-mode-pills' },
          [
            ['slider', isVideo ? 'Side by side' : 'Before / After'],
            ['after', 'After'],
            ['before', 'Before'],
          ].map(([key, label]) => h('button', {
            type: 'button',
            class: `tab${viewMode === key ? ' active' : ''}`,
            onclick: () => { viewMode = key; renderViewer(); },
          }, label)));
        viewerBar.append(modeTabs);
      }

      const actions = h('div', { class: 'row gap', style: 'margin-left:auto' },
        !isVideo ? h('button', {
          type: 'button', class: 'btn small ghost',
          onclick: () => lightbox(result.url, { mime: result.mime }),
        }, 'Full screen') : null,
        h('button', { type: 'button', class: 'btn small ghost', onclick: downloadResult }, 'Download'));
      viewerBar.append(actions);
    } else if (source) {
      const isVideo = source.mime === 'video/mp4';
      const media = isVideo
        ? h('video', { src: source.url, controls: true, loop: true, playsinline: true, class: 'upscale-single-media' })
        : h('img', { src: source.url, alt: 'Selected source', class: 'upscale-single-media' });
      viewerStage.append(media);
      if (busy) {
        viewerStage.append(h('div', { class: 'upscale-busy-overlay' },
          h('div', { class: 'spinner' }),
          h('span', {}, activeJob.stage || 'Upscaling…')));
      }
    } else {
      viewerStage.append(h('div', { class: 'upscale-empty-stage' },
        busy ? h('div', { class: 'spinner' }) : null,
        h('p', { class: 'muted' }, busy ? (activeJob.stage || 'Upscaling…') : 'Your Before / After comparison will appear here.')));
    }

    if (activeJob) {
      if (activeJob.status === 'error') {
        statusLine.textContent = `Upscale failed: ${activeJob.error || 'Unknown error'}`;
        statusLine.style.color = 'var(--danger)';
      } else if (activeJob.status === 'cancelled') {
        statusLine.textContent = 'Upscale cancelled.';
        statusLine.style.color = '';
      } else if (activeJob.status === 'done') {
        const parts = [];
        if (result?.width && result?.height) parts.push(`${result.width} × ${result.height}`);
        const fpsVal = result?.meta?.target_fps || activeJob.target_fps;
        if (fpsVal) parts.push(`${fpsVal} fps`);
        const info = parts.length ? ` (${parts.join(' · ')})` : '';
        statusLine.textContent = `Complete${info}${result?.savedAssetId ? ' · saved encrypted to Library' : ''}`;
        statusLine.style.color = 'var(--ok)';
      } else {
        statusLine.textContent = activeJob.stage || 'Upscaling…';
        statusLine.style.color = '';
      }
    } else {
      statusLine.textContent = source
        ? 'Ready to upscale.'
        : 'Select an image or MP4 video to upscale.';
      statusLine.style.color = '';
    }
  }

  function syncRunButton() {
    const busy = Boolean(activeJob && (activeJob.status === 'starting' || activeJob.status === 'running'));
    const isVideo = source?.mime === 'video/mp4';
    const targetFps = isVideo ? Number(fpsSel.value || 0) : 0;
    const fpsOnly = isVideo && resSel.value === '0' && targetFps > 0;
    const selectedModel = status.models.find(m => m.file === modelSel.value);
    const ready = status.mock || (fpsOnly
      ? status.env === 'ready'
      : (status.env === 'ready' && status.runtime?.present && selectedModel?.ready));
    runBtn.disabled = busy || !source || !ready;
    if (busy) {
      runBtn.textContent = fpsOnly ? 'Interpolating…' : 'Upscaling…';
    } else if (fpsOnly) {
      runBtn.textContent = `Boost to ${targetFps} fps`;
    } else if (isVideo && targetFps > 0) {
      runBtn.textContent = `Upscale + ${targetFps} fps`;
    } else {
      runBtn.textContent = 'Upscale';
    }
    cancelBtn.hidden = !busy;
  }

  async function startUpscale() {
    if (!source) return;
    clearResult();
    renderViewer();
    runBtn.disabled = true;
    try {
      const keys = getApiKeys();
      const isVideo = source.mime === 'video/mp4';
      const headers = {
        'X-Pleo-Mime': source.mime,
        'X-Pleo-Model': modelSel.value,
        'X-Pleo-Resolution': resSel.value,
        'X-Pleo-Color': colorSel.value,
        'X-Pleo-Seed': String(parseInt(seedInput.value, 10) || 42),
        'X-Pleo-Batch': isVideo ? batchSel.value : '1',
        'X-Pleo-Target-Fps': isVideo ? fpsSel.value : '0',
      };
      if (keys.hf) headers['X-Pleo-Hf-Key'] = keys.hf;
      const res = await api('/api/upscale/run', { method: 'POST', body: source.bytes, headers });
      activeJob = res.job;
      renderViewer();
      syncRunButton();
    } catch (e) {
      toast(e.message, 'error');
      syncRunButton();
    }
  }

  async function cancelUpscale() {
    cancelBtn.disabled = true;
    try {
      await api('/api/upscale/cancel', { method: 'POST' });
      toast('Stopping upscale…');
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      cancelBtn.disabled = false;
    }
  }

  async function collectUpscaleResult(job) {
    if (!job?.result_id || collectedResults.has(job.result_id)) return;
    collectedResults.add(job.result_id);
    try {
      const resp = await apiBlob(`/api/results/${job.result_id}`);
      const meta = decodeMetaHeader(resp.headers.get('x-pleo-meta-plain'));
      const contentType = (resp.headers.get('content-type') || '').split(';')[0];
      const mime = contentType && contentType !== 'application/octet-stream' ? contentType : (job.mime || 'image/png');
      const bytes = await resp.arrayBuffer();
      if (disposed) return;

      clearResult();
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const dims = mime.startsWith('video/')
        ? await probeVideoDims(url)
        : (meta.width && meta.height ? { width: meta.width, height: meta.height } : await probeImageDims(url));
      if (disposed) { URL.revokeObjectURL(url); return; }

      result = { url, mime, width: dims.width, height: dims.height, meta, savedAssetId: null };
      renderViewer();

      // Encrypt client-side (v2 AAD) and save to Library, then discard transient outbox copy.
      const encMeta = await encryptJSON({
        ...meta,
        width: dims.width ?? meta.width,
        height: dims.height ?? meta.height,
        mime,
        saved: Date.now(),
      }, 'asset-meta');
      const encBlob = await encryptBytes(bytes, 'asset-blob');
      const entry = await api('/api/assets', {
        method: 'POST',
        body: encBlob,
        headers: {
          'X-Pleo-Kind': 'generated',
          'X-Pleo-Meta': encMeta,
          'X-Pleo-Mime': mime,
        },
      });
      await api(`/api/results/${job.result_id}`, { method: 'DELETE' }).catch(() => {});
      if (!disposed && result) {
        result.savedAssetId = entry.id;
        renderViewer();
        toast('Upscaled result saved to Library (encrypted)', 'success');
      }
    } catch (e) {
      if (!disposed) {
        toast(`Upscale result failed: ${e.message}`, 'error');
      }
    }
  }

  async function refreshStatus() {
    try {
      status = await api('/api/upscale/status');
      if (disposed) return;
      renderSetup();
      populateModelSelect();
      syncRunButton();
    } catch { /* ignore transient poll errors */ }
  }

  // ---------------- Layout mount ----------------

  root.append(
    h('div', { class: 'orbit-head' },
      h('h1', {}, 'Upscale'),
      status.mock ? h('span', { class: 'badge warn' }, 'mock mode') : h('span', { class: 'badge' }, 'SeedVR2 · RIFE')),
    setupDetails,
    h('div', { class: 'orbit-workspace upscale-workspace' }, controlsCard, viewerCard),
  );

  renderSetup();
  populateModelSelect();
  renderSource();
  renderViewer();
  syncRunButton();

  if (activeJob?.status === 'done' && activeJob.result_id) {
    collectUpscaleResult(activeJob);
  }

  const off = onEvent((ev) => {
    if (disposed) return;
    if (ev.type === 'env' && ev.model_id === 'upscaler') {
      if (ev.status === 'ready') toast('SeedVR2 environment ready', 'success');
      if (ev.status === 'error') toast(`SeedVR2 env failed: ${ev.detail}`, 'error');
      refreshStatus();
    } else if (ev.type === 'upscale_runtime') {
      if (ev.status === 'ready') toast('SeedVR2 runtime ready', 'success');
      if (ev.status === 'error') toast(`SeedVR2 runtime failed: ${ev.detail}`, 'error');
      refreshStatus();
    } else if (ev.type === 'upscale_download') {
      status.download = ev;
      renderSetup();
      if (ev.status === 'done') {
        toast('SeedVR2 checkpoint ready', 'success');
        refreshStatus();
      } else if (ev.status === 'error') {
        toast(`Checkpoint download failed: ${ev.detail}`, 'error');
        refreshStatus();
      }
    } else if (ev.type === 'upscale' && ev.job) {
      activeJob = ev.job;
      renderViewer();
      syncRunButton();
      if (ev.job.status === 'done' && ev.job.result_id) {
        collectUpscaleResult(ev.job);
      } else if (ev.job.status === 'error') {
        toast(`Upscale failed: ${ev.job.error || 'Unknown error'}`, 'error');
      }
    }
  });

  return () => {
    disposed = true;
    off();
    clearSource();
    clearResult();
  };
}
