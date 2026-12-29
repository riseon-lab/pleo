// Running view: generation controls, live step viewer, queue, lightbox.
import { getApiKeys } from './settings.js';
import { api, apiBlob, onEvent } from '../api.js';
import { encryptBytes, encryptJSON } from '../crypto.js';
import { getParams, saveParams, getLoraStack, saveLoraStack, getUI, saveUI } from '../state.js';
import { h, clear, toast, modal, lightbox, confirmModal, fmtBytes } from '../ui.js';
import { assetMime, decryptedAssetURL, evictDecryptedAssetURL, saveReferenceAsset } from './assets.js';
import { uploadLora } from './loras.js';
import { characterSwap } from '../studio/character-swap.js';
import { carDesign } from './car-design.js';
import { icon } from '../studio/icons.js';

// FHD presets are snapped to the models' 16px latent grid (1080 → 1072).
const PRESETS = [
  { label: 'Square 512 × 512', w: 512, h: 512 },
  { label: 'Square 1024 × 1024', w: 1024, h: 1024 },
  { label: 'Portrait 832 × 1216', w: 832, h: 1216 },
  { label: 'Social portrait 4:5 · 896 × 1120', w: 896, h: 1120 },
  { label: 'Landscape 1216 × 832', w: 1216, h: 832 },
  { label: 'Portrait FHD 1072 × 1920', w: 1072, h: 1920 },
  { label: 'Landscape FHD 1920 × 1072', w: 1920, h: 1072 },
];

const WAN_VIDEO = {
  fpsOptions: [12, 16, 20, 24],
  secondsOptions: [3, 4, 5, 6, 7, 8],
  tiers: {
    '480p': { label: '480p', detail: 'Safer · faster', maxArea: 480 * 832 },
    '720p': { label: '720p', detail: 'More detail · higher VRAM', maxArea: 720 * 1280 },
  },
  aspects: {
    source: { label: 'Source', detail: 'Keep framing' },
    '9:16': { label: 'Portrait 9:16', detail: 'Centre crop' },
  },
};
const SOURCE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const SHEET_ROLES = {
  outfit: {label: 'Outfit', instruction: 'Match the garments, silhouette, layers, colours, fabric and accessories shown in the sheet.'},
  style: {label: 'Style', instruction: 'Match the sheet’s visual treatment, including palette, texture, lighting and finish. Follow the prompt for clothing.'},
  both: {label: 'Outfit and style', instruction: 'Match the sheet’s garments, layers and accessories along with its palette, texture, lighting and finish.'},
};
const VIDEO_MIMES = new Set(['video/mp4']);
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_VIDEO_BYTES = 64 * 1024 * 1024;
const collectingResults = new Set();
const referenceDrafts = new Map(); // In-memory references survive switching workspaces.
const extraReferenceDrafts = new Map();
let styleSheetDraft;

export async function render(root, workspace = 'create') {
  const car = workspace === 'cars';
  const swapping = workspace === 'character-swap';
  const [modelsRes, queueRes] = await Promise.all([api('/api/models'), api('/api/queue')]);
  const models = car || swapping ? modelsRes.models.filter(m => m.family === 'qwen-image-2.1') : modelsRes.models;
  if (!models.length) {
    root.append(h('div', { class: 'card' }, h('h2', {}, 'No models configured'), h('p', { class: 'muted' }, 'Add entries to models.json.')));
    return;
  }
  let modelId = getUI().selectedModel;
  if (!models.some(m => m.id === modelId)) {
    modelId = models[0].id;
    if (!car && !swapping) saveUI({ selectedModel: modelId });
  }
  let model = models.find(m => m.id === modelId);
  const draftKey = () => swapping ? 'character-swap:' + modelId : car ? `car:${modelId}` : modelId;
  let params = getParams(draftKey(), defaultsOf(model));
  let loraStack = normalizeStack(getLoraStack(draftKey()), model.lora_defaults);
  let refFile = referenceDrafts.get(draftKey()) || null;
  let extraRefs = [...(extraReferenceDrafts.get(draftKey()) || [])];
  let drivingFile = null; // transient plaintext driving video
  let videoTier = params.video_tier || model.defaults?.video_tier || '480p';
  let videoAspect = params.video_aspect || model.defaults?.video_aspect || 'source';
  let videoFps = params.fps || model.defaults?.fps || 16;
  let videoSeconds = params.video_seconds || Math.round(((params.num_frames || 81) - 1) / videoFps) || 5;
  let resultObjectURL = null;
  let liveJobId = null;
  let displayedJobId = null;
  let hasLivePreview = false;
  let stopRequested = false;
  let liveLightbox = null;
  let disposed = false;
  let sheetLoading = false;

  // ---------- controls ----------
  const modelSel = h('select', {
    id: 'studio-model', 'aria-label': 'Model',
    onchange: () => {
      persist();
      modelId = modelSel.value;
      model = models.find(m => m.id === modelId);
      params = getParams(draftKey(), defaultsOf(model));
      loraStack = normalizeStack(getLoraStack(draftKey()), model.lora_defaults);
      refFile = referenceDrafts.get(draftKey()) || null;
      extraRefs = [...(extraReferenceDrafts.get(draftKey()) || [])];
      refInput.value = videoInput.value = '';
      if (!car && !swapping) saveUI({ selectedModel: modelId });
      syncInputs();
    },
  }, models.map(m => h('option', { value: m.id, selected: m.id === modelId }, m.name)));

  const prompt = h('textarea', { class: 'main-prompt', placeholder: 'Prompt…', oninput: persist });
  const promptHelp = h('p', { class: 'muted field-help', hidden: true }, 'Describe the action and camera movement. This distilled CFG 1 profile does not use a negative prompt.');
  const promptField = h('label', { class: 'field' }, h('span', {}, swapping ? 'Custom instructions' : 'Prompt'), prompt, promptHelp);
  const swap = swapping ? characterSwap(params.swapPreset, () => { syncSwapPreset(); persist(); }, chooseSourceAsset, () => refFile) : null;
  const design = car ? carDesign(params.design, persist) : null;
  const negative = h('textarea', { placeholder: 'Negative prompt (optional)', style: 'min-height:48px', oninput: persist });
  const negativeField = h('label', { class: 'field' }, h('span', {}, 'Negative prompt'), negative);
  const steps = num({ min: 1, max: 200, step: 1, oninput: () => { persist(); renderVideoTiming(); } });
  const cfg = num({ min: 0, max: 30, step: 0.1 });
  const seed = num({ min: -1, max: 2147483647, step: 1 });
  const width = num({ min: 64, max: 2048, step: 8, oninput: () => { presetSel.value = 'custom'; persist(); syncAspect(); } });
  const height = num({ min: 64, max: 2048, step: 8, oninput: () => { presetSel.value = 'custom'; persist(); syncAspect(); } });
  const presetSel = h('select', {
    'aria-label': 'Output format',
    onchange: () => {
      const p = PRESETS.find(p => p.label === presetSel.value);
      if (p) { width.value = p.w; height.value = p.h; persist(); syncAspect(); }
    },
  },
    PRESETS.map(p => h('option', { value: p.label }, p.label)),
    h('option', { value: 'custom' }, 'Custom'));

  const stepCfgFields = h('div', { class: 'grid2' },
    h('label', { class: 'field' }, h('span', {}, 'Steps'), steps),
    h('label', { class: 'field' }, h('span', {}, 'CFG scale'), cfg));
  const resolutionField = h('label', { class: 'field' }, h('span', {}, 'Resolution'), presetSel);
  const dimensionFields = h('div', { class: 'grid2' },
    h('label', { class: 'field' }, h('span', {}, 'Width'), width),
    h('label', { class: 'field' }, h('span', {}, 'Height'), height));
  const seedField = h('label', { class: 'field' }, h('span', {}, 'Seed (−1 = random)'), seed);

  function num(attrs) { return h('input', { type: 'number', oninput: persist, ...attrs }); }

  const refInput = h('input', { type: 'file', accept: '.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp', onchange: async () => {
    const files = [...refInput.files];
    refInput.value = '';
    if (!files.length) return;
    for (const f of supportsMultiRef() ? files : files.slice(0, 1)) {
      await useSourceFile(f);
    }
  } });
  const refThumb = h('img', { class: 'reference-thumb', alt: 'Selected reference', hidden: !refFile, src: refFile?.url });
  const refStrip = h('div', { class: 'ref-strip', hidden: true });
  const refLabel = h('span', {}, 'Reference image (required for edit models)');
  const refClear = h('button', { class: 'btn ghost small', type: 'button', hidden: true, onclick: () => {
    for (const r of [refFile, ...extraRefs]) {
      if (r?.ownedURL && r.url) URL.revokeObjectURL(r.url);
    }
    referenceDrafts.delete(draftKey());
    extraReferenceDrafts.delete(draftKey());
    refFile = null;
    extraRefs = [];
    swap?.refresh(); if (swapping) syncSourcePreview();
    refInput.value = '';
    syncRefs();
    renderVideoSource(); syncAspect();
  } }, 'Clear reference');
  const refField = h('div', { class: 'field', style: 'grid-column:1 / -1' },
    h('label', { class: 'field' }, refLabel, refInput), refThumb, refStrip, h('div', { class: 'row gap' },
      h('button', { class: 'btn ghost small', onclick: () => chooseSourceAsset() }, 'Choose from Library'), refClear));

  const sheetInput = h('input', {type: 'file', accept: [...SOURCE_MIMES].join(','), 'aria-label': 'Style or outfit sheet'});
  const sheetThumb = h('img', {class: 'reference-thumb', alt: 'Selected style or outfit sheet'});
  const sheetName = h('span', {class: 'muted', role: 'status'});
  const sheetRole = h('select', {'aria-label': 'Use sheet for', onchange: persist},
    Object.entries(SHEET_ROLES).map(([value, role]) => h('option', {value}, role.label)));
  const sheetRoleField = h('label', {class: 'field'}, h('span', {}, 'Use sheet for'), sheetRole);
  const chooseSheet = h('button', {class: 'btn ghost small', onclick: () => chooseSourceAsset(
    (bytes, name, mime) => setStyleSheet(new File([bytes], name, {type: mime})), 'Choose a style or outfit sheet')}, 'Choose sheet from Library');
  const clearSheet = h('button', {class: 'btn ghost small', onclick: () => {
    URL.revokeObjectURL(styleSheetDraft.url);
    styleSheetDraft = undefined;
    syncStyleSheet();
  }}, 'Remove sheet');
  const sheetField = h('div', {class: 'field', hidden: true},
    h('label', {class: 'field'}, h('span', {}, 'Style or outfit sheet (optional)'), sheetInput),
    h('div', {class: 'row gap'}, chooseSheet, clearSheet),
    sheetThumb, sheetName, sheetRoleField);
  sheetInput.onchange = async () => {
    const file = sheetInput.files[0];
    if (!file) return;
    try { await setStyleSheet(file, true); }
    catch (e) { toast(`Could not use sheet: ${e.message}`, 'error'); }
    finally { sheetInput.value = ''; }
  };

  const videoInput = h('input', { type: 'file', accept: '.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp', hidden: true, onchange: async () => {
    const f = videoInput.files[0];
    if (f) await useSourceFile(f);
  } });
  const videoSourceImg = h('img', { alt: 'Video start frame', hidden: true });
  const videoSourceEmpty = h('div', { class: 'video-source-empty' }, 'Drop in the frame you want to animate');
  const videoSourceMeta = h('p', { class: 'muted video-source-meta' }, 'JPG, PNG or WebP');
  const videoSourceDrop = h('div', {
    class: 'video-source-drop',
    onclick: () => videoInput.click(),
    ondragover: e => { e.preventDefault(); videoSourceDrop.classList.add('dragging'); },
    ondragleave: () => videoSourceDrop.classList.remove('dragging'),
    ondrop: async e => {
      e.preventDefault();
      videoSourceDrop.classList.remove('dragging');
      const f = [...e.dataTransfer.files].find(file => SOURCE_MIMES.has(sourceMime(file)));
      if (f) await useSourceFile(f);
    },
  }, videoSourceImg, videoSourceEmpty);
  const videoSourceLabel = h('span', {}, 'Start image');
  const chooseImageBtn = h('button', { class: 'btn ghost small', onclick: () => videoInput.click() }, 'Choose image');
  const videoSourceField = h('div', { class: 'field' },
    videoSourceLabel, videoSourceDrop, videoSourceMeta,
    h('div', { class: 'row gap video-source-actions' },
      chooseImageBtn,
      h('button', { class: 'btn ghost small', onclick: () => chooseSourceAsset() }, 'Choose from Assets'),
      videoInput));

  const drivingInput = h('input', { type: 'file', accept: '.mp4,video/mp4', hidden: true, onchange: async () => {
    const f = drivingInput.files[0];
    if (f) await useDrivingFile(f);
  } });
  const drivingPreview = h('video', { muted: true, playsinline: true, preload: 'metadata', hidden: true });
  const drivingEmpty = h('div', { class: 'video-source-empty' }, 'Drop in the video that guides motion and timing');
  const drivingMeta = h('p', { class: 'muted video-source-meta' }, 'MP4 · up to 64 MB');
  const drivingLabel = h('span', {}, 'Driving video');
  const drivingDrop = h('div', {
    class: 'video-source-drop', onclick: () => drivingInput.click(),
    ondragover: e => { e.preventDefault(); drivingDrop.classList.add('dragging'); },
    ondragleave: () => drivingDrop.classList.remove('dragging'),
    ondrop: async e => {
      e.preventDefault();
      drivingDrop.classList.remove('dragging');
      const f = [...e.dataTransfer.files].find(file => VIDEO_MIMES.has(sourceMime(file)));
      if (f) await useDrivingFile(f);
    },
  }, drivingPreview, drivingEmpty);
  const drivingField = h('div', { class: 'field', hidden: true },
    drivingLabel, drivingDrop, drivingMeta,
    h('div', { class: 'row gap video-source-actions' },
      h('button', { class: 'btn ghost small', onclick: () => drivingInput.click() }, 'Choose video'),
      h('button', { class: 'btn ghost small', onclick: chooseDrivingAsset }, 'Choose from Assets'),
      drivingInput));

  const aspectButtons = h('div', { class: 'video-tier', role: 'group', 'aria-label': 'Video framing' }, Object.entries(WAN_VIDEO.aspects).map(([aspect, item]) =>
    h('button', { onclick: () => { videoAspect = aspect; renderVideoAspect(); persist(); syncAspect(); } },
      h('strong', {}, item.label), h('small', {}, item.detail))));
  const videoAspectField = h('div', { class: 'field' }, h('span', {}, 'Framing'), aspectButtons);
  const tierButtons = h('div', { class: 'video-tier' }, Object.entries(WAN_VIDEO.tiers).map(([tier, item]) =>
    h('button', { onclick: () => { videoTier = tier; renderVideoTier(); persist(); syncAspect(); } },
      h('strong', {}, item.label), h('small', {}, item.detail))));
  const videoTierField = h('div', { class: 'field' }, h('span', {}, 'Output tier'), tierButtons);
  const fpsButtons = h('div', { class: 'video-pills video-fps', role: 'group', 'aria-label': 'Frames per second' }, WAN_VIDEO.fpsOptions.map(fps =>
    h('button', { onclick: () => { videoFps = fps; renderVideoTiming(); persist(); } }, `${fps} fps`)));
  const videoFpsField = h('div', { class: 'field' }, h('span', {}, 'Frame rate'), fpsButtons);
  const secondsButtons = h('div', { class: 'video-pills video-seconds', role: 'group', 'aria-label': 'Video duration' }, WAN_VIDEO.secondsOptions.map(seconds =>
    h('button', { onclick: () => { videoSeconds = seconds; renderVideoTiming(); persist(); } }, `${seconds}s`)));
  const videoSecondsField = h('div', { class: 'field' }, h('span', {}, 'Duration'), secondsButtons);
  const videoOutputLine = h('p', { class: 'muted video-output-line' }, 'Output follows the start image aspect ratio.');
  const wanInfoTitle = h('strong', {}, 'LightX2V 720p distilled experts');
  const wanInfoDescription = h('p', {}, '2026 high-noise + low-noise quality checkpoints');
  const wanTimingInfo = h('p', {});
  const wanInfo = h('div', { class: 'wan-baked' },
    h('div', { class: 'row between' }, wanInfoTitle, h('span', { class: 'badge ok' }, 'baked')),
    wanInfoDescription,
    wanTimingInfo);
  const wanControls = h('div', { hidden: true }, videoSourceField, drivingField, videoAspectField, videoTierField,
    videoSecondsField, videoFpsField, videoOutputLine, wanInfo);

  const loraSummary = h('div', { class: 'lora-chiprow' });
  const loraBtn = h('button', { class: 'btn ghost small', onclick: openLoraModal }, 'Manage LoRAs');
  const loraTitle = h('span', {}, 'LoRA stack');
  const loraHelp = h('p', { class: 'muted field-help', hidden: true }, 'Stack up to four files. High and Low are expert stages, not a two-LoRA limit; new imports default to H 0.70 / L 0.50.');
  const loraField = h('div', { class: 'field' },
    loraTitle, loraHelp, loraSummary, h('div', { style: 'margin-top:8px' }, loraBtn));

  const genBtn = h('button', { class: 'btn studio-generate', onclick: submit }, 'Generate image');
  const advanced = h('details', { class: 'studio-advanced', id: 'studio-advanced' },
    h('summary', {}, icon('adjustments'), 'Generation settings', h('span', { class: 'muted' }, 'Seed, steps, guidance & dimensions')),
    h('div', { class: 'advanced-body' }, negativeField, stepCfgFields, dimensionFields, seedField));

  // ---------- viewer ----------
  const previewImg = h('img', { alt: 'preview', hidden: true });
  const previewVideo = h('video', { controls: true, playsinline: true, loop: true, preload: 'metadata', hidden: true });
  const previewEmpty = h('div', { class: 'preview-empty studio-example' },
    h('img', { src: car ? '/assets/car-studio.jpg' : '/assets/studio-example.jpg',
      alt: car ? 'Automotive photography example' : 'Editorial portrait example' }),
    h('span', { class: 'studio-example-label' }, 'Example image'));
  function syncSourcePreview() {
    previewEmpty.classList.add('swap-source-preview');
    clear(previewEmpty);
    if (refFile && swap.usesSource()) previewEmpty.append(h('img', {src: refFile.url, alt: 'Source photo'}),
      h('span', {class: 'studio-example-label'}, 'Source photo'));
    else previewEmpty.append(h('span', {class: 'muted'}, swap.usesSource()
      ? 'Choose the source photo to edit.' : 'Add your character, outfit and pose to create a photo.'));
  }
  function syncSwapPreset() {
    refField.hidden = !swap.usesSource();
    genBtn.textContent = swap.usesSource() ? 'Generate edit' : 'Generate photo';
    syncSourcePreview();
  }
  const generationMotion = h('div', { class: 'generation-motion', 'aria-hidden': true, hidden: true },
    h('i', {}), h('i', {}), h('i', {}));
  const previewLabel = h('span', { class: 'generation-label', hidden: true }, 'Preparing your image');
  const previewBox = h('div', { class: 'preview-box', 'aria-label': 'Generation viewer', 'aria-busy': false },
    generationMotion, previewImg, previewVideo, previewEmpty, previewLabel);
  const progressBar = h('div', {});
  const progressWrap = h('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Generation progress',
    'aria-valuemin': 0, 'aria-valuemax': 100, style: 'visibility:hidden' }, progressBar);
  const statusText = h('span', { class: 'muted', id: 'gen-status', role: 'status' }, 'Idle');
  const stopButton = h('button', { class: 'btn ghost small', hidden: true, id: 'cancel-btn', onclick: cancelCurrent }, 'Stop generation');
  const peekButton = h('button', { class: 'text-btn', hidden: true, onclick: openLivePreview }, icon('zoom-in'), 'Enlarge preview');
  const statusLine = h('div', { class: 'row between' },
    statusText, h('div', { class: 'generation-actions' }, peekButton, stopButton));
  const viewer = h('div', { class: 'viewer-card studio-viewer' },
    h('div', { class: 'preview-shell' }, previewBox),
    progressWrap, statusLine);

  const queueList = h('div', { class: 'queue-list' });
  const clearBtn = h('button', {
    class: 'btn small ghost', onclick: async () => {
      try {
        await api('/api/queue/clear', { method: 'POST' });
        toast('Queue history cleared (assets stay in the library)', 'success');
        refreshQueue();
      } catch (e) { toast(e.message, 'error'); }
    },
  }, 'Clear history');
  const queueCount = h('span', { class: 'muted' }, 'No active jobs');
  const queueCard = h('details', { class: 'studio-queue', id: 'studio-queue' },
    h('summary', {}, icon('stack-2'), 'Queue & recent generations', queueCount),
    h('div', { class: 'queue-body' }, h('div', { class: 'row between' }, h('h3', {}, 'Queue'), clearBtn), queueList));
  const controls = h('section', { class: 'orbit-controls' },
    ...(swap ? [swap.element, refField, swap.references, loraField, promptField] :
      [promptField, design?.element, refField, sheetField, h('label', { class: 'field' }, h('span', {}, 'Model'), modelSel), loraField]),
    wanControls,
    advanced, h('div', { class: 'studio-command' }, resolutionField, genBtn));
  const badgeHost = h('span', {}, runnerBadge(modelsRes.runner, models));
  root.append(h('div', { class: 'view-head orbit-head' },
    h('h1', {}, swapping ? 'Character Swap' : car ? 'Car studio' : 'Create'), badgeHost),
    h('div', { class: 'run-layout orbit-workspace' }, controls, viewer), queueCard);
  syncInputs();
  if (queueRes.current) {
    beginJob(queueRes.current);
    if (queueRes.current.progress) showStep({ job_id: queueRes.current.id, ...queueRes.current.progress });
    else setStatus(queueRes.current.status === 'starting' ? 'Preparing model…' : 'Generating…', { cancellable: true, progress: 0 });
  }
  renderQueue(queueRes);

  // ---------- behavior ----------
  function defaultsOf(m) {
    return { prompt: '', negative: '', ...m.defaults, ...(car ? { width: 1216, height: 832 } : {}) };
  }

  function persist() {
    saveParams(draftKey(), {
      prompt: prompt.value, negative: negative.value,
      steps: +steps.value, cfg: +cfg.value, seed: +seed.value,
      width: +width.value, height: +height.value,
      video_tier: videoTier,
      video_aspect: videoAspect,
      video_seconds: videoSeconds,
      num_frames: videoFrameCount(),
      fps: videoFps,
      ...(swap ? {swapPreset: swap.preset()} : {}),
      ...(supportsStyleSheet() ? {sheetRole: sheetRole.value} : {}),
      ...(design ? { design: design.values() } : {}),
    });
  }

  function syncInputs() {
    const isVideo = isVideoKind(model.kind);
    if (!car && !swapping) saveUI({ selectedModel: modelId, [isVideo ? 'studioVideoModel' : 'studioImageModel']: modelId });
    const isDriven = isDrivenKind(model.kind);
    const isLockedVideo = model.kind === 'img2video' || model.kind === 'motion2video';
    prompt.value = params.studio && params.studio.mode !== 'manual' ? '' : params.prompt ?? '';
    prompt.placeholder = swapping ? 'Optional changes or a LoRA trigger word…' : car ? 'Describe the car or the changes you want…' : 'Prompt…';
    negative.value = params.negative ?? '';
    steps.value = params.steps ?? 4;
    cfg.value = params.cfg ?? 1;
    seed.value = params.seed ?? -1;
    width.value = params.width ?? 1024;
    height.value = params.height ?? 1024;
    videoTier = params.video_tier || model.defaults?.video_tier || '480p';
    videoAspect = params.video_aspect || model.defaults?.video_aspect || 'source';
    videoFps = model.kind === 'img2video' && WAN_VIDEO.fpsOptions.includes(+params.fps)
      ? +params.fps : model.video?.output_fps || model.defaults?.fps || 16;
    const savedSeconds = params.video_seconds || Math.round(((params.num_frames || 81) - 1) / videoFps);
    videoSeconds = WAN_VIDEO.secondsOptions.includes(+savedSeconds) ? +savedSeconds : 5;
    const p = PRESETS.find(p => p.w === +width.value && p.h === +height.value);
    presetSel.value = p ? p.label : 'custom';
    wanControls.hidden = !isVideo;
    promptHelp.hidden = !isVideo;
    promptHelp.textContent = model.kind === 'img2video'
      ? 'Describe the action and camera movement. This distilled CFG 1 profile does not use a negative prompt.'
      : model.kind === 'motion2video'
        ? 'Describe the reference character and desired setting; the driving video supplies motion and timing.'
        : 'Describe the finished shot, including the subject, environment, lighting and style.';
    negativeField.hidden = isLockedVideo;
    stepCfgFields.hidden = isLockedVideo;
    resolutionField.hidden = isVideo;
    dimensionFields.hidden = isVideo;
    refField.style.display = model.kind === 'edit' || model.supports_reference_image ? '' : 'none';
    syncRefs();
    sheetRole.value = Object.hasOwn(SHEET_ROLES, params.sheetRole) ? params.sheetRole : 'outfit';
    sheetField.hidden = !supportsStyleSheet();
    if (!sheetField.hidden) syncStyleSheet();
    drivingField.hidden = !isDriven;
    videoSecondsField.hidden = isDriven;
    videoFpsField.hidden = isDriven;
    loraField.hidden = isDriven;
    loraTitle.textContent = model.kind === 'img2video' ? `Wan LoRA stack · up to ${wanLoraDefaults(model).maxStack}` : 'LoRA stack';
    loraHelp.hidden = model.kind !== 'img2video';
    videoSourceLabel.textContent = model.kind === 'img2video' ? 'Start image' : 'Reference image';
    chooseImageBtn.textContent = model.kind === 'img2video' ? 'Choose image' : 'Choose reference';
    drivingLabel.textContent = model.kind === 'video2video' ? 'Source video' : 'Driving video';
    drivingEmpty.textContent = model.kind === 'video2video'
      ? 'Drop in the video you want to recreate' : 'Drop in the video that guides motion and timing';
    wanInfoTitle.textContent = model.kind === 'img2video' ? 'LightX2V 720p distilled experts'
      : model.kind === 'motion2video' ? 'Wan Animate 2 distilled' : 'VACE 14B';
    wanInfoDescription.textContent = model.kind === 'img2video' ? '2026 high-noise + low-noise quality checkpoints'
      : model.kind === 'motion2video' ? 'Raw-video performance transfer · 10-step distilled profile'
        : 'Source-guided whole-shot recreation · reference image conditioned';
    if (swap) syncSwapPreset();
    else genBtn.textContent = isVideo ? 'Generate video' : 'Generate image';
    renderVideoTier();
    renderVideoAspect();
    renderVideoTiming();
    renderVideoSource();
    renderDrivingSource();
    renderLoraSummary();
    syncAspect();
  }

  function syncAspect() {
    if (liveJobId) return;
    if (isVideoKind(model.kind)) {
      const dimensions = videoSourceDimensions();
      previewBox.style.aspectRatio = videoAspect === '9:16' ? '9 / 16' : dimensions
        ? `${dimensions.width} / ${dimensions.height}` : '16 / 9';
    } else {
      previewBox.style.aspectRatio = `${+width.value || 16} / ${+height.value || 9}`;
    }
    previewImg.style.objectFit = isVideoKind(model.kind) && videoAspect === '9:16' ? 'cover' : 'contain';
  }

  function renderVideoTier() {
    [...tierButtons.children].forEach((button, i) => {
      button.classList.toggle('selected', Object.keys(WAN_VIDEO.tiers)[i] === videoTier);
    });
    renderVideoSource();
  }

  function renderVideoAspect() {
    [...aspectButtons.children].forEach((button, i) => {
      const selected = Object.keys(WAN_VIDEO.aspects)[i] === videoAspect;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', selected);
    });
    videoSourceDrop.classList.toggle('portrait', videoAspect === '9:16');
    renderVideoSource();
  }

  function videoFrameCount() {
    if (!isDrivenKind(model.kind)) return videoSeconds * videoFps + 1;
    const cfg = model.video || {};
    const maxSeconds = cfg.max_source_seconds || 5;
    const seconds = Math.min(drivingFile?.duration || maxSeconds, maxSeconds);
    const multiple = cfg.frame_multiple || 1;
    const maxFrames = cfg.max_frames || Math.round(maxSeconds * videoFps) + 1;
    return Math.min(maxFrames, Math.max(multiple + 1,
      Math.floor(Math.max(1, Math.round(seconds * videoFps)) / multiple) * multiple + 1));
  }

  function renderVideoTiming() {
    [...fpsButtons.children].forEach((button, i) => {
      const selected = WAN_VIDEO.fpsOptions[i] === videoFps;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', selected);
    });
    [...secondsButtons.children].forEach((button, i) => {
      const selected = WAN_VIDEO.secondsOptions[i] === videoSeconds;
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', selected);
    });
    const frames = videoFrameCount();
    if (model.kind === 'img2video') {
      wanTimingInfo.textContent = `CFG 1 / 1 · 4 steps · ${frames} frames · ${videoFps} fps · ${videoSeconds}s${frames > 81 ? ' · long clip: more VRAM' : ''}`;
      genBtn.textContent = `Generate ${videoSeconds}s video`;
    } else if (isDrivenKind(model.kind)) {
      const maxSeconds = model.video?.max_source_seconds || 5;
      const stepCount = model.kind === 'video2video' ? +steps.value : model.defaults.steps;
      wanTimingInfo.textContent = `${stepCount} steps · ${frames} frames · ${videoFps} fps · source ${drivingFile ? `${Math.min(drivingFile.duration, maxSeconds).toFixed(1)}s` : `up to ${maxSeconds}s`}`;
      genBtn.textContent = 'Generate guided video';
    }
  }

  function renderVideoSource() {
    const ready = Boolean(refFile?.url);
    videoSourceImg.hidden = !ready;
    videoSourceEmpty.hidden = ready;
    if (ready) videoSourceImg.src = refFile.url;
    if (!refFile) {
      videoSourceMeta.textContent = 'JPG, PNG or WebP';
      videoOutputLine.textContent = videoAspect === '9:16'
        ? `${videoTier} tier · portrait 9:16 · centre crop`
        : `Output follows the ${model.kind === 'video2video' ? 'driving video' : model.kind === 'motion2video' ? 'reference image' : 'start image'} aspect ratio.`;
      return;
    }
    const size = wanOutputSize();
    videoSourceMeta.textContent = `${refFile.name}${refFile.width ? ` · ${refFile.width}×${refFile.height}` : ''}`;
    videoOutputLine.textContent = size
      ? `${videoTier} tier · ${size.width}×${size.height} output · ${videoAspect === '9:16' ? 'portrait centre crop' : 'source aspect preserved'}`
      : `${videoTier} tier · source aspect preserved`;
  }

  function videoSourceDimensions() {
    return model.kind === 'video2video' ? drivingFile : refFile;
  }

  function wanOutputSize() {
    const source = videoSourceDimensions();
    if (videoAspect !== '9:16' && (!source?.width || !source?.height)) return null;
    return wanOutputSizeFor(source?.width || 9, source?.height || 16);
  }

  function wanOutputSizeFor(sourceWidth, sourceHeight) {
    const area = (WAN_VIDEO.tiers[videoTier] || WAN_VIDEO.tiers['480p']).maxArea;
    if (videoAspect === '9:16') {
      const unit = Math.floor(Math.sqrt(area / (9 * 16)) / 16) * 16;
      return { width: 9 * unit, height: 16 * unit };
    }
    const ratio = sourceHeight / sourceWidth;
    const height = Math.floor(Math.round(Math.sqrt(area * ratio)) / 16) * 16;
    const width = Math.floor(Math.round(Math.sqrt(area / ratio)) / 16) * 16;
    return { width, height };
  }

  async function useSourceFile(file) {
    const mime = sourceMime(file);
    if (!SOURCE_MIMES.has(mime)) return toast('Choose a JPG, PNG or WebP image', 'error');
    if (file.size > MAX_SOURCE_BYTES) return toast('Reference image must be 32 MB or smaller', 'error');
    try {
      const bytes = await file.arrayBuffer();
      await setSource(bytes, file.name, mime, null, true);
    } catch (e) { toast(`Could not use image: ${e.message}`, 'error'); }
  }

  function supportsMultiRef() {
    return !car && !swapping && model.family === 'qwen-image-2.1' && model.supports_reference_image;
  }

  function allRefs() {
    if (!refFile) return [];
    return supportsMultiRef() ? [refFile, ...extraRefs] : [refFile];
  }

  function maxUserRefs() {
    return styleSheetDraft ? 9 : 10;
  }

  function removeRefAt(index) {
    const refs = allRefs();
    const [removed] = refs.splice(index, 1);
    if (removed?.ownedURL && removed.url) URL.revokeObjectURL(removed.url);
    refFile = refs[0] || null;
    extraRefs = refs.slice(1);
    if (refFile) referenceDrafts.set(draftKey(), refFile);
    else referenceDrafts.delete(draftKey());
    if (extraRefs.length) extraReferenceDrafts.set(draftKey(), [...extraRefs]);
    else extraReferenceDrafts.delete(draftKey());
    syncRefs();
    renderVideoSource();
    syncAspect();
  }

  function syncRefs() {
    const multi = supportsMultiRef();
    const refs = allRefs();
    refInput.multiple = multi;
    if (swapping) {
      refLabel.textContent = refFile ? 'Source photo · ' + refFile.name : 'Source photo';
    } else if (refs.length > 1) {
      refLabel.textContent = `References (${refs.length}) · <image1>–<image${refs.length}>`;
    } else if (refFile) {
      refLabel.textContent = 'Reference · ' + refFile.name;
    } else {
      refLabel.textContent = model.supports_reference_image ? 'Reference image (optional)' : 'Reference image (required for edit models)';
    }
    refClear.textContent = refs.length > 1 ? 'Clear references' : 'Clear reference';
    refClear.hidden = !refs.length || !model.supports_reference_image;
    if (multi && refs.length) {
      refThumb.hidden = true;
      refThumb.removeAttribute('src');
      clear(refStrip);
      refs.forEach((r, idx) => {
        refStrip.append(h('div', { class: 'ref-tile', title: r.name },
          h('img', { src: r.url, alt: `Reference ${idx + 1}: ${r.name}` }),
          h('span', { class: 'ref-tile-idx' }, `#${idx + 1}`),
          h('button', {
            type: 'button',
            class: 'ref-tile-rm',
            'aria-label': `Remove reference ${idx + 1}`,
            onclick: () => removeRefAt(idx),
          }, '×')));
      });
      refStrip.hidden = false;
    } else {
      refStrip.hidden = true;
      clear(refStrip);
      refThumb.hidden = !refFile;
      if (refFile) refThumb.src = refFile.url;
      else refThumb.removeAttribute('src');
    }
  }

  async function setSource(bytes, name, mime, existingURL = null, save = false) {
    const append = supportsMultiRef() && Boolean(refFile);
    if (append && 1 + extraRefs.length >= maxUserRefs()) {
      throw new Error(`Up to ${maxUserRefs()} reference images can be attached`);
    }
    const url = existingURL || URL.createObjectURL(new Blob([bytes], { type: mime }));
    let dimensions;
    try {
      dimensions = await imageDimensions(url);
      if (dimensions.width * dimensions.height > 64_000_000) throw new Error('Image has too many pixels');
      if (isVideoKind(model.kind) && model.kind !== 'video2video') {
        const size = wanOutputSizeFor(dimensions.width, dimensions.height);
        if (Math.min(size.width, size.height) < 64 || Math.max(size.width, size.height) > 2048) {
          throw new Error('Image aspect ratio is too extreme for Wan video');
        }
      }
      if (save) await saveReferenceAsset(bytes, name, mime);
    }
    catch (e) {
      if (!existingURL) URL.revokeObjectURL(url);
      throw e;
    }
    const item = {
      b64: bufToB64(bytes), name, mime, url,
      width: dimensions.width, height: dimensions.height,
      ownedURL: !existingURL,
    };
    if (append) {
      extraRefs.push(item);
      extraReferenceDrafts.set(draftKey(), [...extraRefs]);
    } else {
      if (refFile?.ownedURL && refFile.url) URL.revokeObjectURL(refFile.url);
      refFile = item;
      referenceDrafts.set(draftKey(), refFile);
    }
    swap?.refresh();
    if (swapping) {
      syncSourcePreview();
      const scale = Math.min(1, 2048 / Math.max(dimensions.width, dimensions.height));
      const snap = n => Math.max(64, Math.round(n * scale / 16) * 16);
      width.value = snap(dimensions.width);
      height.value = snap(dimensions.height);
      presetSel.value = PRESETS.find(p => p.w === +width.value && p.h === +height.value)?.label || 'custom';
      persist();
    }
    syncRefs();
    renderVideoSource();
    syncAspect();
    if (save) toast(`${name} saved to Assets (encrypted)`, 'success');
  }

  function supportsStyleSheet() {
    return !car && !swapping && model.family === 'qwen-image-2.1' && model.supports_reference_image;
  }

  function syncStyleSheet() {
    sheetThumb.hidden = sheetRoleField.hidden = clearSheet.hidden = !styleSheetDraft;
    sheetInput.disabled = chooseSheet.disabled = clearSheet.disabled = sheetLoading;
    sheetName.textContent = sheetLoading ? 'Loading sheet…' : styleSheetDraft?.name || '';
    if (styleSheetDraft) sheetThumb.src = styleSheetDraft.url;
    else sheetThumb.removeAttribute('src');
  }

  async function setStyleSheet(file, save = false) {
    if (sheetLoading || disposed) return;
    if (!styleSheetDraft && allRefs().length >= 10) {
      throw new Error('Remove one reference image first (max 10 images including a sheet)');
    }
    const mime = sourceMime(file);
    if (!SOURCE_MIMES.has(mime)) throw new Error('Choose a JPG, PNG or WebP image');
    if (file.size > MAX_SOURCE_BYTES) throw new Error('Sheet must be 32 MB or smaller');
    const url = URL.createObjectURL(file);
    sheetLoading = true;
    syncStyleSheet();
    try {
      const {width, height} = await imageDimensions(url);
      if (width * height > 64_000_000) throw new Error('Sheet has too many pixels');
      const bytes = await file.arrayBuffer();
      if (save) await saveReferenceAsset(bytes, file.name, mime);
      if (disposed) {
        URL.revokeObjectURL(url);
        return;
      }
      if (styleSheetDraft) URL.revokeObjectURL(styleSheetDraft.url);
      styleSheetDraft = {name: file.name, url, b64: bufToB64(bytes)};
    } catch (error) {
      URL.revokeObjectURL(url);
      throw error;
    } finally {
      sheetLoading = false;
      syncStyleSheet();
    }
  }

  async function chooseSourceAsset(accept = setSource, title) {
    try {
      const { assets } = await api('/api/assets');
      const images = assets.filter(a => SOURCE_MIMES.has(assetMime(a)));
      if (!images.length) return toast('No image assets available', 'error');
      const grid = h('div', { class: 'asset-grid source-asset-grid' });
      const picker = modal(title || (model.kind === 'img2video' ? 'Choose start image' : 'Choose reference image'), grid, { wide: true });
      for (const a of images.slice(0, 60)) {
        const img = h('img', { alt: a.kind, loading: 'lazy' });
        const tile = h('button', { class: 'asset-tile source-asset-tile', onclick: async () => {
          try {
            const url = img.src || await decryptedAssetURL(a.id, assetMime(a));
            const bytes = await (await fetch(url)).arrayBuffer();
            await accept(bytes, `asset-${a.id}`, assetMime(a), url);
            picker.close();
          } catch (e) { toast(`Could not use asset: ${e.message}`, 'error'); }
        } }, img, h('span', { class: 'badge tag' }, a.kind));
        grid.append(tile);
        decryptedAssetURL(a.id, assetMime(a)).then(url => { img.src = url; }).catch(() => tile.remove());
      }
    } catch (e) { toast(e.message, 'error'); }
  }

  function renderDrivingSource() {
    const ready = Boolean(drivingFile?.url);
    drivingPreview.hidden = !ready;
    drivingEmpty.hidden = ready;
    if (ready && drivingPreview.src !== drivingFile.url) {
      drivingPreview.src = drivingFile.url;
      drivingPreview.load();
    }
    const maxSeconds = model.video?.max_source_seconds || 5;
    drivingMeta.textContent = drivingFile
      ? `${drivingFile.name} · ${drivingFile.width}×${drivingFile.height} · ${drivingFile.duration.toFixed(1)}s${drivingFile.duration > maxSeconds ? ` · first ${maxSeconds}s used` : ''}`
      : `MP4 · up to 64 MB · first ${maxSeconds}s used`;
    renderVideoTiming();
    renderVideoSource();
    syncAspect();
  }

  async function useDrivingFile(file) {
    const mime = sourceMime(file);
    if (!VIDEO_MIMES.has(mime)) return toast('Choose an MP4 video', 'error');
    if (file.size > MAX_SOURCE_VIDEO_BYTES) return toast('Driving video must be 64 MB or smaller', 'error');
    try {
      await setDriving(await file.arrayBuffer(), file.name, mime, null, true);
    } catch (e) { toast(`Could not use video: ${e.message}`, 'error'); }
  }

  async function setDriving(bytes, name, mime, existingURL = null, save = false) {
    const url = existingURL || URL.createObjectURL(new Blob([bytes], { type: mime }));
    let dimensions;
    try {
      dimensions = await videoDimensions(url);
      if (dimensions.width * dimensions.height > 16_777_216 || Math.max(dimensions.width, dimensions.height) > 4096) {
        throw new Error('Video resolution is too large');
      }
      if (model.kind === 'video2video') {
        const size = wanOutputSizeFor(dimensions.width, dimensions.height);
        if (Math.min(size.width, size.height) < 64 || Math.max(size.width, size.height) > 2048) {
          throw new Error('Video aspect ratio is too extreme for VACE');
        }
      }
      if (save) await saveReferenceAsset(bytes, name, mime);
    } catch (e) {
      if (!existingURL) URL.revokeObjectURL(url);
      throw e;
    }
    if (drivingFile?.ownedURL && drivingFile.url) URL.revokeObjectURL(drivingFile.url);
    drivingFile = { b64: bufToB64(bytes), name, mime, url, ...dimensions, ownedURL: !existingURL };
    renderDrivingSource();
    if (save) toast(`${name} saved to Assets (encrypted)`, 'success');
  }

  async function chooseDrivingAsset() {
    try {
      const { assets } = await api('/api/assets');
      const videos = assets.filter(a => VIDEO_MIMES.has(assetMime(a)));
      if (!videos.length) return toast('No MP4 assets available', 'error');
      const grid = h('div', { class: 'asset-grid source-asset-grid' });
      const picker = modal('Choose driving video', grid, { wide: true });
      for (const a of videos.slice(0, 60)) {
        const video = h('video', { muted: true, playsinline: true, preload: 'metadata', 'aria-label': 'Driving video' });
        const tile = h('button', { class: 'asset-tile source-asset-tile', onclick: async () => {
          try {
            const url = video.src || await decryptedAssetURL(a.id, assetMime(a));
            const bytes = await (await fetch(url)).arrayBuffer();
            await setDriving(bytes, `asset-${a.id}`, assetMime(a), url);
            picker.close();
          } catch (e) { toast(`Could not use asset: ${e.message}`, 'error'); }
        } }, video, h('span', { class: 'badge tag' }, 'video'));
        grid.append(tile);
        decryptedAssetURL(a.id, assetMime(a)).then(url => { video.src = url; }).catch(() => tile.remove());
      }
    } catch (e) { toast(e.message, 'error'); }
  }

  function renderLoraSummary() {
    clear(loraSummary);
    if (!loraStack.length) loraSummary.append(h('span', { class: 'muted' }, 'None imported'));
    for (const l of loraStack) {
      loraSummary.append(h('span', { class: `lora-chip${l.enabled ? '' : ' off'}` },
        model.kind === 'img2video'
          ? `${l.enabled ? '' : '⏸ '}${l.file} · H ${l.high_strength.toFixed(2)} · L ${l.low_strength.toFixed(2)}`
          : `${l.enabled ? '' : '⏸ '}${l.file} · ${l.strength.toFixed(2)}`));
    }
  }

  async function openLoraModal() {
    const { loras } = await api('/api/loras');
    const isVideo = model.kind === 'img2video';
    const loraDefaults = wanLoraDefaults(model);
    const body = h('div', {});
    const stackList = h('div', { class: 'list' });
    const libList = h('div', { class: 'list' });
    const wanStackNote = h('p', { class: 'muted' });

    function persistStack() {
      saveLoraStack(draftKey(), loraStack);
      renderLoraSummary();
    }

    function drawModal() {
      clear(stackList);
      if (isVideo) {
        wanStackNote.textContent = `Wan 2.2 I2V LoRAs only; compatibility is checked at generation · ${loraStack.length} / ${loraDefaults.maxStack} slots used`;
      }
      if (!loraStack.length) stackList.append(h('p', { class: 'muted' }, 'Nothing imported — add from the library below.'));
      for (const l of loraStack) {
        const check = h('input', { type: 'checkbox', checked: l.enabled, title: 'Active in generations', 'aria-label': `Use ${l.file}` });
        check.onchange = () => { l.enabled = check.checked; persistStack(); };
        const remove = h('button', {
          class: 'icon-btn', 'aria-label': `Remove ${l.file} from stack`, onclick: () => {
            loraStack = loraStack.filter(x => x !== l);
            persistStack();
            drawModal();
          },
        }, '✕');
        let controls;
        if (isVideo) {
          const high = h('input', { type: 'range', min: 0, max: 2, step: 0.05, value: l.high_strength });
          const low = h('input', { type: 'range', min: 0, max: 2, step: 0.05, value: l.low_strength });
          const highValue = h('span', { class: 'mono' }, l.high_strength.toFixed(2));
          const lowValue = h('span', { class: 'mono' }, l.low_strength.toFixed(2));
          high.oninput = () => { l.high_strength = +high.value; highValue.textContent = l.high_strength.toFixed(2); persistStack(); };
          low.oninput = () => { l.low_strength = +low.value; lowValue.textContent = l.low_strength.toFixed(2); persistStack(); };
          controls = h('div', { class: 'wan-lora-controls' },
            h('label', {}, h('span', {}, 'High · motion'), high, highValue),
            h('label', {}, h('span', {}, 'Low · detail'), low, lowValue), remove);
        } else {
          const slider = h('input', { type: 'range', min: 0, max: 2, step: 0.05, value: Math.max(0, l.strength), 'aria-label': `${l.file} strength` });
          const valLabel = h('span', { class: 'mono', style: 'width:48px;text-align:right' }, l.strength.toFixed(2));
          slider.oninput = () => { l.strength = +slider.value; valLabel.textContent = l.strength.toFixed(2); persistStack(); };
          controls = h('div', { class: 'lora-stack-controls' },
            h('div', { class: 'lora-stack-slider' }, slider), valLabel, remove);
        }
        stackList.append(h('div', { class: 'list-row lora-stack-row' },
          check,
          h('div', { class: 'grow lora-stack-name' }, l.file),
          controls));
      }
      clear(libList);
      const available = loras.filter(lora => !loraStack.some(l => l.file === lora.file));
      if (!available.length) libList.append(h('p', { class: 'muted' },
        loras.length ? 'Everything from the library is already imported.' : 'No local LoRAs yet — download some from the LoRAs page.'));
      for (const lora of available) {
        const stackFull = isVideo && loraStack.length >= loraDefaults.maxStack;
        libList.append(h('div', { class: 'list-row' },
          h('div', { class: 'grow' },
            h('div', {}, lora.label || lora.file),
            h('div', { class: 'muted mono' }, `${lora.file} · ${fmtBytes(lora.size)}`)),
          h('button', {
            class: 'btn small ghost', disabled: stackFull,
            title: stackFull ? `Wan supports up to ${loraDefaults.maxStack} LoRAs` : null,
            onclick: () => {
              if (isVideo && loraStack.length >= loraDefaults.maxStack) return;
              loraStack.push({
                file: lora.file,
                strength: 1.0,
                high_strength: loraDefaults.highStrength,
                low_strength: loraDefaults.lowStrength,
                enabled: true,
              });
              persistStack();
              drawModal();
            },
          }, stackFull ? 'Stack full' : 'Add')));
      }
    }

    body.append(h('h3', {}, 'Stack'),
      h('p', { class: 'muted' }, isVideo
        ? 'High shapes motion and composition; Low shapes texture and detail. Checkbox pauses both without losing their strengths.'
        : 'Checkbox toggles a LoRA without losing its strength; ✕ removes it.'),
      ...(isVideo ? [wanStackNote] : []),
      stackList,
      h('h3', { class: 'section-gap' }, 'Library'), libList);
    if (swapping) {
      const file = h('input', {type: 'file', accept: '.safetensors', hidden: true});
      const attach = h('button', {class: 'btn small', onclick: () => file.click()}, 'Attach character LoRA');
      file.onchange = async () => {
        const chosen = file.files[0];
        if (!chosen) return;
        attach.disabled = true;
        try {
          const filename = await uploadLora(chosen, pct => { attach.textContent = 'Uploading · ' + pct + '%'; });
          loraStack.push({file: filename, enabled: true, strength: 1});
          loras.push({file: filename, size: chosen.size});
          persistStack();
          drawModal();
        } catch (e) { toast(e.message, 'error'); }
        finally { attach.disabled = false; attach.textContent = 'Attach character LoRA'; file.value = ''; }
      };
      body.append(attach, file);
    }
    drawModal();
    modal('LoRA stack', body, { wide: true });
  }

  async function submit() {
    persist();
    const isVideo = isVideoKind(model.kind);
    const isDriven = isDrivenKind(model.kind);
    const enabledLoras = loraStack.filter(l => l.enabled);
    let edit;
    if (swap) {
      try { edit = swap.request(refFile, enabledLoras, prompt.value); }
      catch (e) { toast(e.message, 'error'); return; }
    }
    const basePrompt = edit ? edit.prompt : design ? design.prompt(prompt.value, Boolean(refFile)) : prompt.value.trim();
    if (!basePrompt) { toast(car ? 'Describe your car or choose a design detail first' : 'Enter a prompt first', 'error'); return; }
    if (supportsStyleSheet() && sheetLoading) { toast('Wait for the sheet to finish loading', 'error'); return; }
    const sheet = supportsStyleSheet() ? styleSheetDraft : undefined;
    const refs = allRefs();
    const role = SHEET_ROLES[sheetRole.value];
    const requestPrompt = sheet ? [
      basePrompt,
      refs.length === 1 && 'Use <image1> as the main reference for the subject or composition described in the prompt.',
      refs.length > 1 && `Use <image1> through <image${refs.length}> as the main references for the subject or composition described in the prompt.`,
      'Use <image' + (refs.length + 1) + '> as the ' + role.label.toLowerCase() + ' reference. ' + role.instruction,
      'Create one coherent image that follows the requested subject, pose and composition. Treat the sheet as a guide and produce a single scene free of panels, labels and swatches.',
    ].filter(Boolean).join('\n') : basePrompt;
    if (model.kind === 'edit' && !refFile) { toast('This model needs a reference image', 'error'); return; }
    if (isVideo && !refFile) { toast(model.kind === 'img2video' ? 'Wan needs a start image' : 'This model needs a reference image', 'error'); return; }
    if (isDriven && !drivingFile) { toast('This model needs a driving video', 'error'); return; }
    if (model.kind === 'img2video' && enabledLoras.length > wanLoraDefaults(model).maxStack) {
      toast(`Wan supports at most ${wanLoraDefaults(model).maxStack} stacked LoRAs`, 'error');
      return;
    }

    let w = +width.value;
    let hgt = +height.value;
    if (!isVideo) {
      // Snap dimensions to the model's latent grid (e.g. 1080 -> 1072 for 16px).
      const mult = model.dim_multiple || 16;
      const snap = v => Math.max(64, Math.min(2048, Math.floor((2 * v + mult - 1) / (2 * mult)) * mult));
      [w, hgt] = [snap(w), snap(hgt)];
      if (w !== +width.value || hgt !== +height.value) {
        width.value = w; height.value = hgt;
        persist(); syncAspect();
        toast(`Resolution adjusted to ${w}×${hgt} (${model.name} needs multiples of ${mult})`);
      }
    }
    genBtn.disabled = true;
    try {
      const videoSize = wanOutputSize() || {
        width: model.defaults?.width || 832,
        height: model.defaults?.height || 480,
      };
      if (isVideo && (Math.min(videoSize.width, videoSize.height) < 64 || Math.max(videoSize.width, videoSize.height) > 2048)) {
        toast('Source aspect ratio is too extreme for Wan video', 'error');
        return;
      }
      const body = isVideo ? {
        model_id: modelId,
        prompt: requestPrompt,
        negative_prompt: model.kind === 'video2video' ? negative.value : '',
        steps: model.kind === 'video2video' ? +steps.value : model.defaults.steps,
        cfg: model.kind === 'video2video' ? +cfg.value : model.defaults.cfg,
        width: videoSize.width,
        height: videoSize.height,
        seed: +seed.value,
        loras: model.kind === 'img2video' ? enabledLoras.map(l => ({
          file: l.file,
          high_strength: l.high_strength,
          low_strength: l.low_strength,
        })) : [],
        ref_image_b64: refFile.b64,
        video_tier: videoTier,
        video_aspect: videoAspect,
        num_frames: videoFrameCount(),
        fps: videoFps,
      } : {
        model_id: modelId,
        prompt: requestPrompt,
        negative_prompt: negative.value,
        steps: +steps.value, cfg: +cfg.value,
        width: w, height: hgt,
        seed: +seed.value,
        loras: enabledLoras.map(l => ({ file: l.file, strength: l.strength })),
      };
      if (edit) {
        body.ref_image_b64 = edit.images[0].b64;
        body.extra_images_b64 = edit.images.slice(1).map(image => image.b64);
      } else if (sheet) {
        body.ref_image_b64 = (refs[0] || sheet).b64;
        const extras = [...refs.slice(1), ...(refs.length ? [sheet] : [])];
        if (extras.length) body.extra_images_b64 = extras.map(r => r.b64);
      } else if ((model.kind === 'edit' || model.supports_reference_image) && refs.length) {
        body.ref_image_b64 = refs[0].b64;
        if (refs.length > 1) body.extra_images_b64 = refs.slice(1).map(r => r.b64);
      }
      if (isDriven) body.ref_video_b64 = drivingFile.b64;
      if (isVideo && !liveJobId) {
        if (resultObjectURL) URL.revokeObjectURL(resultObjectURL);
        resultObjectURL = null;
        const guide = isDriven ? drivingFile : refFile;
        showMedia(guide.url, guide.mime, videoSize.width, videoSize.height);
      }
      body.hf_key = (await getApiKeys()).hf_key || null;
      const res = await api('/api/generate', { method: 'POST', body });
      toast(res.position > 1 ? `Queued (position ${res.position})` : `${isVideo ? 'Video generation' : 'Generation'} started`);
      if (res.position <= 1) viewer.scrollIntoView({
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center',
      });
      refreshQueue();
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      genBtn.disabled = false;
    }
  }

  async function cancelCurrent() {
    if (liveJobId && !stopRequested) {
      const id = liveJobId;
      stopRequested = true;
      setStatus(statusText.textContent, { cancellable: true });
      try { await api(`/api/jobs/${id}/cancel`, { method: 'POST' }); } catch (e) {
        if (liveJobId === id) {
          stopRequested = false;
          setStatus('Generating…', { cancellable: true });
        }
        toast(e.message, 'error');
      }
    }
  }

  function beginJob(job) {
    if (displayedJobId !== job.id) {
      displayedJobId = job.id;
      hasLivePreview = false;
      stopRequested = false;
      previewImg.hidden = previewVideo.hidden = previewEmpty.hidden = true;
      previewVideo.pause();
      previewImg.onclick = null;
      previewImg.style.cursor = '';
      previewImg.style.objectFit = 'contain';
      previewBox.classList.remove('has-live-preview');
      peekButton.hidden = true;
      previewLabel.textContent = 'Waiting for first preview';
      if (liveLightbox) liveLightbox.media.hidden = true;
    }
    liveJobId = job.id;
    setPreviewAspect(job.width, job.height);
  }

  function setStatus(text, { cancellable = false, progress = null, busy = cancellable } = {}) {
    statusText.textContent = stopRequested && cancellable ? 'Stopping after this step…' : text;
    stopButton.hidden = !cancellable;
    stopButton.disabled = stopRequested;
    stopButton.textContent = stopRequested ? 'Stopping…' : 'Stop generation';
    previewBox.classList.toggle('is-generating', busy);
    previewBox.setAttribute('aria-busy', String(busy));
    generationMotion.hidden = !busy;
    if (busy) previewLabel.hidden = false;
    else if (!hasLivePreview || text === 'Done') previewLabel.hidden = true;
    progressWrap.style.visibility = progress === null ? 'hidden' : 'visible';
    if (progress !== null) {
      progressBar.style.width = `${progress}%`;
      progressWrap.setAttribute('aria-valuenow', String(progress));
    }
    if (liveLightbox?.media.isConnected) {
      liveLightbox.frame.classList.toggle('is-generating', busy);
      liveLightbox.status.textContent = statusText.textContent;
      liveLightbox.stop.hidden = !cancellable;
      liveLightbox.stop.disabled = stopRequested;
      liveLightbox.stop.textContent = stopButton.textContent;
    }
  }

  function openLivePreview() {
    if (!hasLivePreview) return;
    liveLightbox?.close();
    const status = h('span', { role: 'status' }, statusText.textContent);
    const stop = h('button', { class: 'btn ghost small', onclick: cancelCurrent,
      disabled: stopRequested, hidden: !liveJobId }, stopButton.textContent);
    liveLightbox = { ...lightbox(previewImg.src, { metaEl: h('div', { class: 'live-preview-controls' }, status, stop) }), status, stop };
    liveLightbox.frame.classList.add('generation-peek');
    liveLightbox.media.style.setProperty('--preview-ratio', previewImg.naturalWidth / previewImg.naturalHeight || 1);
    liveLightbox.frame.classList.toggle('is-generating', previewBox.classList.contains('is-generating'));
    liveLightbox.media.alt = 'Live generation preview';
  }

  function showStep(ev) {
    if (liveJobId && ev.job_id !== liveJobId) return;
    if (!liveJobId) beginJob({ id: ev.job_id, width: ev.width, height: ev.height });
    if (ev.preview_b64) {
      showMedia(`data:image/png;base64,${ev.preview_b64}`);
      hasLivePreview = true;
      previewBox.classList.add('has-live-preview');
      previewImg.alt = 'Live generation preview';
      previewImg.onclick = openLivePreview;
      previewImg.style.cursor = 'zoom-in';
      peekButton.hidden = false;
    }
    const pct = ev.total ? Math.round(ev.step / ev.total * 100) : 0;
    const rawStage = ev.stage || ev.phase;
    const stage = {
      prepare: 'Preparing image and prompt', high_noise: 'High-noise expert · motion and composition',
      switch: 'Switching experts', low_noise: 'Low-noise expert · detail and refinement',
      decode: 'Decoding video', encode: 'Encoding MP4',
    }[rawStage] || rawStage;
    previewLabel.textContent = ev.preview_kind === 'unavailable' ? 'Preview unavailable · generation continues'
      : hasLivePreview ? 'Live preview · early details may change' : 'Waiting for first preview';
    setStatus(ev.preview_kind === 'unavailable' ? `Step ${ev.step} / ${ev.total} · preview unavailable`
      : stage || `Step ${ev.step} / ${ev.total}`, { cancellable: true, progress: pct });
  }

  function setPreviewAspect(mediaWidth, mediaHeight) {
    if (mediaWidth > 0 && mediaHeight > 0) previewBox.style.aspectRatio = `${mediaWidth} / ${mediaHeight}`;
    if (mediaWidth > 0 && mediaHeight > 0 && liveLightbox?.media.isConnected) {
      liveLightbox.media.style.setProperty('--preview-ratio', mediaWidth / mediaHeight);
    }
  }

  function showMedia(url, mime = 'image/png', mediaWidth = 0, mediaHeight = 0) {
    setPreviewAspect(mediaWidth, mediaHeight);
    const isVideo = mime.startsWith('video/');
    previewVideo.hidden = !isVideo;
    previewImg.hidden = isVideo;
    previewImg.onclick = null;
    previewImg.style.cursor = '';
    if (isVideo) {
      liveLightbox?.close();
      liveLightbox = null;
      previewVideo.src = url;
      previewVideo.load();
    } else {
      previewVideo.pause();
      previewVideo.removeAttribute('src');
      previewVideo.load();
      previewImg.src = url;
      if (liveLightbox?.media.isConnected) { liveLightbox.media.src = url; liveLightbox.media.hidden = false; }
    }
    previewEmpty.hidden = true;
  }

  async function refreshQueue() { renderQueue(await api('/api/queue')); }

  function renderQueue(q) {
    clear(queueList);
    const active = q.queued.length + (q.current ? 1 : 0);
    queueCount.textContent = active ? `${active} active` : `${q.history.length} recent`;
    if (isVideoKind(modelKind(q.current?.model_id))) {
      setPreviewAspect(q.current.width, q.current.height);
    }
    const rows = [];
    if (q.current) rows.push([q.current, 'now']);
    for (const j of q.queued) rows.push([j, 'queued']);
    for (const j of q.history.slice(0, 12)) rows.push([j, 'past']);
    if (!rows.length) queueList.append(h('p', { class: 'muted' }, 'Nothing queued.'));
    for (const [j, kind] of rows) {
      if (j.status === 'done' && j.result_id && !j.asset_id) collectResult(j);
      const badgeClass = { done: 'ok', error: 'err', blocked: 'err', cancelled: 'warn', running: 'busy', starting: 'busy', queued: '' }[j.status] || '';
      let thumb = null;
      if (j.asset_id) {
        const mime = jobMime(j);
        const media = mime.startsWith('video/')
          ? h('video', { class: 'queue-thumb', muted: true, playsinline: true, preload: 'metadata', 'aria-label': 'Video result' })
          : h('img', { class: 'queue-thumb', alt: 'result' });
        decryptedAssetURL(j.asset_id, mime).then(url => {
          media.src = url;
          media.onclick = () => lightbox(url, { mime, metaEl: h('span', {}, j.prompt) });
        }).catch(() => media.remove());
        thumb = media;
      }
      const remove = kind === 'past'
        ? h('button', {
          class: 'icon-btn', 'aria-label': 'Remove from history', onclick: async () => {
            if (j.asset_id) {
              if (!await confirmModal('Remove generation',
                'This removes the entry AND deletes the saved asset from the library.')) return;
              await api(`/api/assets/${j.asset_id}`, { method: 'DELETE' }).catch(() => { });
              evictDecryptedAssetURL(j.asset_id);
            }
            api(`/api/jobs/${j.id}/history`, { method: 'DELETE' }).then(refreshQueue).catch(e => toast(e.message, 'error'));
          },
        }, '✕')
        : h('button', { class: 'icon-btn', 'aria-label': 'Cancel', onclick: () => api(`/api/jobs/${j.id}/cancel`, { method: 'POST' }).then(refreshQueue).catch(e => toast(e.message, 'error')) }, '✕');
      queueList.append(h('div', { class: 'queue-item' },
        thumb,
        h('span', { class: `badge ${badgeClass}` }, j.status),
        h('span', { class: 'qprompt', title: j.error || j.prompt }, `${modelName(j.model_id)} — ${j.prompt}`),
        j.error ? h('span', { class: 'muted', title: j.error }, '⚠') : null,
        remove));
    }
  }

  function modelName(id) { return (models.find(m => m.id === id) || { name: id }).name; }
  function modelKind(id) { return (models.find(m => m.id === id) || {}).kind; }
  function jobMime(job) {
    return job.mime || job.output_mime || (isVideoKind(modelKind(job.model_id)) ? 'video/mp4' : 'image/png');
  }

  async function collectResult(job) {
    // The attach-asset call republishes the job's "done" event; don't try to
    // collect the same (already-consumed) outbox result twice.
    if (job.dataset_shot || collectingResults.has(job.result_id)) return;
    collectingResults.add(job.result_id);
    let shownResult = false;
    try {
      const resp = await apiBlob(`/api/results/${job.result_id}`);
      const metaB64 = resp.headers.get('x-pleo-meta-plain');
      const meta = metaB64 ? JSON.parse(atob(metaB64)) : {};
      const contentType = (resp.headers.get('content-type') || '').split(';')[0];
      const mime = contentType && contentType !== 'application/octet-stream' ? contentType : jobMime(job);
      const bytes = await resp.arrayBuffer();
      if (!disposed && (!displayedJobId || displayedJobId === job.id)) {
        displayedJobId = job.id;
        if (resultObjectURL) URL.revokeObjectURL(resultObjectURL);
        const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
        resultObjectURL = url;
        showMedia(url, mime, meta.width || job.width, meta.height || job.height);
        previewImg.alt = 'Generated image';
        if (liveLightbox?.media.isConnected) liveLightbox.media.alt = 'Generated image';
        hasLivePreview = false;
        peekButton.hidden = true;
        previewLabel.hidden = true;
        previewBox.classList.remove('has-live-preview');
        setStatus('Done');
        shownResult = true;
        if (mime.startsWith('video/')) {
          previewVideo.onclick = null;
          previewImg.onclick = null;
        } else {
          previewImg.onclick = () => lightbox(url, { mime, metaEl: h('span', {}, metaLine(meta)) });
          previewImg.style.cursor = 'zoom-in';
        }
      }
      // Encrypt in the browser, upload ciphertext, then discard the server copy.
      const encMeta = await encryptJSON({ ...meta, mime, saved: Date.now() }, 'asset-meta');
      const encBlob = await encryptBytes(bytes, 'asset-blob');
      const entry = await api('/api/assets', { method: 'POST', body: encBlob, headers: {
        'X-Pleo-Kind': 'generated', 'X-Pleo-Meta': encMeta, 'X-Pleo-Mime': mime,
      } });
      await api(`/api/results/${job.result_id}`, { method: 'DELETE' });
      await api(`/api/jobs/${job.id}/asset`, { method: 'POST', body: { asset_id: entry.id } }).catch(() => { });
      if (!disposed) {
        toast('Saved to assets (encrypted)', 'success');
        refreshQueue();
      }
    } catch (e) {
      if (!disposed) {
        if (displayedJobId === job.id && !liveJobId) {
          setStatus(shownResult ? 'Image ready · save failed' : 'Result could not be loaded');
        }
        toast(`Result save failed: ${e.message}`, 'error');
      }
    } finally {
      collectingResults.delete(job.result_id);
    }
  }

  function metaLine(meta) {
    return [meta.prompt, meta.seed != null ? `seed ${meta.seed}` : null,
      meta.steps != null ? `${meta.steps} steps` : null,
      meta.cfg != null ? `cfg ${meta.cfg}` : null,
      meta.width && meta.height ? `${meta.width}×${meta.height}` : null,
      meta.num_frames ? `${meta.num_frames} frames` : null,
      meta.fps ? `${meta.fps} fps` : null].filter(Boolean).join(' · ');
  }

  // ---------- live events ----------
  const off = onEvent((ev) => {
    if (ev.type === 'runner') {
      clear(badgeHost).append(runnerBadge(ev, models));
      return;
    }
    if (ev.type === 'step') {
      showStep(ev);
    } else if (ev.type === 'job') {
      const j = ev.job;
      if (j.dataset_shot) { refreshQueue(); return; }
      if (isVideoKind(modelKind(j.model_id)) && j.status !== 'queued' && j.width > 0 && j.height > 0) {
        setPreviewAspect(j.width, j.height);
      }
      if (j.status === 'queued') refreshQueue();
      if (j.status === 'starting') { beginJob(j); setStatus(`Starting ${modelName(j.model_id)}…`, { cancellable: true, progress: 0 }); refreshQueue(); }
      if (j.status === 'running') { beginJob(j); setStatus('Generating…', { cancellable: true, progress: 0 }); refreshQueue(); }
      if (['done', 'error', 'cancelled', 'blocked'].includes(j.status)) {
        if (displayedJobId && displayedJobId !== j.id) { refreshQueue(); return; }
        liveJobId = null;
        stopRequested = false;
        previewLabel.textContent = j.status === 'cancelled' ? 'Stopped · preview only, not saved' : 'Preview only';
        setStatus(j.status === 'done' && j.result_id && !j.asset_id ? 'Finishing image…'
          : j.status === 'cancelled' ? 'Stopped · nothing saved'
          : j.status === 'done' ? 'Done' : `${j.status}${j.error ? `: ${j.error}` : ''}`,
        { busy: j.status === 'done' && Boolean(j.result_id) && !j.asset_id });
        if (j.status === 'done' && j.result_id && !j.asset_id) collectResult(j);
        if (j.status === 'blocked') toast(j.error || 'Blocked by moderation', 'error');
        if (j.status === 'error') toast(j.error || 'Generation failed', 'error');
        refreshQueue();
      }
    }
  });
  return () => {
    disposed = true;
    off();
    liveLightbox?.close();
    previewVideo.pause();
    previewVideo.removeAttribute('src');
    previewVideo.load();
    if (resultObjectURL) URL.revokeObjectURL(resultObjectURL);
    drivingPreview.pause();
    drivingPreview.removeAttribute('src');
    drivingPreview.load();
    if (drivingFile?.ownedURL && drivingFile.url) URL.revokeObjectURL(drivingFile.url);
  };
}

function runnerBadge(runner, models) {
  if (!runner || runner.status === 'stopped') return h('span', { class: 'badge' }, 'runner stopped');
  const model = models.find(m => m.id === runner.model_id);
  const name = model ? model.name : (runner.model_id || 'runner');
  const cls = runner.status === 'busy' ? 'busy' : runner.status === 'ready' ? 'ok' : 'warn';
  return h('span', { class: `badge ${cls}` }, `${name} · ${runner.status}`);
}

function wanLoraDefaults(model) {
  const defaults = model?.lora_defaults || {};
  return {
    highStrength: Number(defaults.high_strength ?? 0.7),
    lowStrength: Number(defaults.low_strength ?? 0.5),
    maxStack: Math.max(1, Math.floor(Number(defaults.max_stack ?? 4))),
  };
}

function normalizeStack(stack, defaults = {}) {
  return (stack || []).map(l => ({
    enabled: true,
    strength: 1.0,
    high_strength: Number(defaults?.high_strength ?? 0.7),
    low_strength: Number(defaults?.low_strength ?? 0.5),
    ...l,
  }));
}

function imageDimensions(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('Unsupported or damaged image'));
    img.src = url;
  });
}

function videoDimensions(url) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.onloadedmetadata = () => {
      if (!video.videoWidth || !video.videoHeight || !Number.isFinite(video.duration) || video.duration <= 0) {
        reject(new Error('Unsupported or damaged video'));
      } else {
        resolve({ width: video.videoWidth, height: video.videoHeight, duration: video.duration });
      }
    };
    video.onerror = () => reject(new Error('Unsupported or damaged MP4 video'));
    video.src = url;
  });
}

function isVideoKind(kind) { return ['img2video', 'motion2video', 'video2video'].includes(kind); }
function isDrivenKind(kind) { return kind === 'motion2video' || kind === 'video2video'; }

function sourceMime(file) {
  if (SOURCE_MIMES.has(file.type) || VIDEO_MIMES.has(file.type)) return file.type;
  return ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp4: 'video/mp4' })[
    String(file.name || '').split('.').pop().toLowerCase()
  ] || '';
}

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
