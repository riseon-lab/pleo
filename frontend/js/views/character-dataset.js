import { api, apiBlob } from '../api.js';
import { bufToB64, decryptJSON } from '../crypto.js';
import { h, confirmModal, lightbox, toast } from '../ui.js';
import { assetMime, decryptedAssetURL } from './assets.js';
import { getApiKeys } from './settings.js';
import { characterShots, identity, runSequence } from '../studio/character-shots.js';

let session;

export function characterDatasetPanel(openDataset) {
  if (!session) session = makePanel();
  session.openDataset = openDataset;
  return session.panel;
}

function makePanel() {
  const panel = h('details', {class: 'card character-builder'});
  const body = h('div', {});
  panel.append(h('summary', {}, 'Generate a character dataset'), body);
  const state = {panel};
  const shots = characterShots();
  const batchId = crypto.randomUUID();
  let ref, model, busy = false, stopping = false, activeJob, datasetId;
  let loading = false, started = false;
  const name = h('input', {type: 'text', value: 'Character study', maxlength: 120, 'aria-label': 'Dataset name'});
  const file = h('input', {type: 'file', accept: 'image/png,image/jpeg,image/webp', 'aria-label': 'Upload character reference'});
  const library = h('select', {'aria-label': 'Choose reference from Assets'}, h('option', {value: ''}, 'Choose from Assets…'));
  const preview = h('img', {alt: 'Original character reference', hidden: true});
  const referenceInfo = h('span', {class: 'muted'});
  const status = h('p', {role: 'status'});
  const makeButton = (label, action) => h('button', {class: 'btn small', onclick: action}, label);
  const start = makeButton('Generate 20 shots', () => run(shots.filter(s => !s.output)));
  const stop = makeButton('Cancel sequence', async () => {
    stopping = true;
    refresh();
    if (activeJob) await cancelJob(activeJob);
  });
  const save = makeButton('Create Dataset', createDataset);
  const rows = new Map();
  const grid = h('div', {class: 'ds-grid'});
  for (const shot of shots) {
    const prompt = h('textarea', {'aria-label': shot.title + ' prompt', maxlength: 3800}, shot.prompt);
    const dim = key => h('input', {type: 'number', min: 64, max: 2048, step: 16, value: shot[key],
      'aria-label': shot.title + ' ' + key, oninput: e => { shot[key] = e.target.valueAsNumber; refresh(); }});
    const width = dim('width'), height = dim('height');
    prompt.oninput = () => { shot.prompt = prompt.value; refresh(); };
    const badge = h('span', {class: 'badge'});
    const image = h('img', {alt: shot.title, hidden: true, onclick: () => lightbox(image.src)});
    const selected = h('input', {type: 'checkbox', onchange: () => { shot.selected = selected.checked; refresh(); }});
    const caption = h('textarea', {'aria-label': shot.title + ' caption', maxlength: 4000,
      oninput: e => { shot.caption = e.target.value; refresh(); }});
    const review = h('div', {hidden: true}, h('label', {}, selected, ' Include in dataset'), h('label', {}, 'Caption', caption));
    const retry = makeButton('Retry shot', () => run([shot]));
    const detail = h('small', {class: 'muted'});
    grid.append(h('article', {class: 'card ds-item'}, h('h3', {}, shot.number + '. ' + shot.title),
      badge, detail, prompt, h('div', {class: 'row gap'}, width, '×', height), image, review, retry));
    rows.set(shot, {prompt, width, height, badge, image, selected, caption, review, retry, detail});
  }
  const reset = makeButton('Start another dataset', async () => {
    if (!datasetId && shots.some(s => s.output) &&
        !await confirmModal('Discard this review?', 'Starting another dataset clears the current shots.', 'Discard and start again')) return;
    for (const s of shots) if (s.output) URL.revokeObjectURL(s.output.url);
    if (ref) URL.revokeObjectURL(ref.url);
    session = makePanel();
    session.openDataset = state.openDataset;
    panel.replaceWith(session.panel);
    session.panel.open = true;
  });
  body.append(h('p', {class: 'muted'}, 'Upload one character photo or a sheet showing the same character. Only selected generated shots enter the dataset. Keep this tab open through review and save.'),
    h('div', {class: 'row gap character-controls'}, file, library, preview, referenceInfo),
    h('p', {class: 'muted'}, 'Qwen Image 2.1 accepts these preset sizes exactly. Custom dimensions must be 64–2048 pixels in multiples of 16.'),
    h('details', {}, h('summary', {}, 'Instruction appended to every prompt'), h('p', {}, identity)),
    h('div', {class: 'row gap character-controls'}, start, stop), status, grid,
    h('div', {class: 'row gap character-controls'}, h('label', {}, 'Dataset name', name), save, reset));
  async function load() {
    loading = true;
    try {
      const [{models}, {assets}] = await Promise.all([api('/api/models'), api('/api/assets')]);
      model = models.find(m => m.id === 'qwen-image-2.1' && m.supports_reference_image);
      for (const a of assets.filter(a => assetMime(a).startsWith('image/'))) {
        const option = h('option', {value: a.id, 'data-mime': assetMime(a)}, a.kind + ' · ' + new Date(a.created * 1000).toLocaleString() + ' · ' + a.id);
        library.append(option);
        if (a.enc_meta) decryptJSON(a.enc_meta).then(meta => {
          if (meta.name) option.textContent = meta.name;
        }).catch(() => {});
      }
      if (!model) throw new Error('Qwen Image 2.1 with reference support is unavailable.');
      panel.removeEventListener('toggle', onToggle);
    } catch (e) { toast(e.message, 'error'); }
    finally { loading = false; refresh(); }
  }
  function onToggle() { if (panel.open && !loading) load(); }
  panel.addEventListener('toggle', onToggle);

  async function setReference(fromAsset) {
    if (busy || started) return;
    busy = true; refresh();
    try {
      let blob, label;
      if (fromAsset) {
        if (!library.value) return;
        const url = await decryptedAssetURL(library.value, library.selectedOptions[0].dataset.mime);
        blob = await (await fetch(url)).blob();
        label = 'Asset ' + library.value;
      } else {
        blob = file.files[0];
        if (!blob) return;
        label = blob.name;
      }
      if (blob.size > 32 * 1024 * 1024) throw new Error('Reference must be 32 MB or smaller.');
      const url = URL.createObjectURL(blob);
      try {
        const probe = new Image();
        probe.src = url;
        await probe.decode();
        const bytes = bufToB64(await blob.arrayBuffer());
        if (ref) URL.revokeObjectURL(ref.url);
        ref = {url, bytes, label};
      } catch (e) { URL.revokeObjectURL(url); throw e; }
      preview.src = url; preview.hidden = false;
      referenceInfo.textContent = label;
      if (fromAsset) file.value = ''; else library.value = '';
    } catch (e) { toast(e.message, 'error'); }
    finally { busy = false; refresh(); }
  }
  file.onchange = () => setReference(false);
  library.onchange = () => setReference(true);
  function valid(s) {
    return s.prompt.trim() && [s.width, s.height].every(v => v >= 64 && v <= 2048 && v % 16 === 0);
  }
  function refresh() {
    const pending = shots.filter(s => !s.output);
    const chosen = shots.filter(s => s.output && s.selected);
    status.textContent = (20 - pending.length) + '/20 complete · ' + chosen.length + ' selected' + (stopping ? ' · Stopping' : '');
    file.disabled = library.disabled = busy || started;
    start.disabled = busy || !model || !ref || !pending.length || !pending.every(valid) || !!datasetId;
    start.textContent = started ? 'Generate remaining shots (' + pending.length + ')' : 'Generate 20 shots';
    stop.hidden = !busy || !started || !state.running;
    stop.disabled = stopping;
    name.disabled = busy || !!datasetId;
    save.disabled = busy || (!datasetId && (!chosen.length || !name.value.trim() || chosen.some(s => !s.caption.trim())));
    save.textContent = datasetId ? 'Open Dataset' : 'Create Dataset';
    reset.hidden = !started || busy;
    for (const s of shots) {
      const r = rows.get(s);
      r.prompt.disabled = r.width.disabled = r.height.disabled = busy || !!s.output || !!datasetId;
      r.badge.textContent = s.status;
      r.detail.textContent = s.error || '';
      r.retry.hidden = !['Failed', 'Cancelled'].includes(s.status) || !!datasetId;
      r.retry.disabled = busy || !valid(s);
      r.review.hidden = r.image.hidden = !s.output;
      if (s.output && r.image.src !== s.output.url) {
        r.image.src = s.output.url;
        r.caption.value = s.caption;
      }
      r.selected.checked = !!s.selected;
      r.selected.disabled = r.caption.disabled = busy || !!datasetId;
    }
  }
  name.oninput = refresh;
  async function cancelJob(id) {
    try { await api('/api/jobs/' + id + '/cancel', {method: 'POST'}); }
    catch (e) { if (e.status !== 404) toast(e.message, 'error'); }
  }
  async function generate(shot, original, key) {
    shot.error = '';
    const {job} = await api('/api/generate', {method: 'POST', body: {
      ...model.defaults, model_id: model.id, dataset_shot: true, hf_key: key,
      ref_image_b64: original, prompt: shot.prompt.trim() + '\n' + identity,
      width: shot.width, height: shot.height, seed: -1,
    }});
    activeJob = job.id;
    try {
      if (stopping) await cancelJob(job.id);
      for (;;) {
        let j;
        try {
          j = await api('/api/jobs/' + job.id + '/status');
        } catch (error) {
          if (error.status && error.status < 500) throw error;
          shot.status = 'Reconnecting';
          refresh();
          await new Promise(resolve => setTimeout(resolve, 3000));
          continue;
        }
        if (j.status === 'done') {
          const response = await apiBlob('/api/results/' + j.result_id);
          const metadata = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(response.headers.get('x-pleo-meta-plain')), c => c.charCodeAt(0))));
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          await api('/api/results/' + j.result_id, {method: 'DELETE'}).catch(() => {});
          return {blob, url, metadata};
        }
        if (['error', 'blocked', 'cancelled'].includes(j.status)) throw new Error(j.error || j.status);
        shot.status = j.status + (j.progress?.step ? ' ' + j.progress.step + '/' + j.progress.total : '');
        refresh();
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    } finally { activeJob = null; }
  }
  async function run(pending) {
    if (busy || !pending.length || !pending.every(valid) || !ref || !model) return;
    busy = started = state.running = true;
    stopping = false; refresh();
    try {
      const key = (await getApiKeys()).hf_key || null;
      await runSequence(pending, ref.bytes, (s, original) => generate(s, original, key), () => stopping, refresh);
    } catch (e) { toast(e.message, 'error'); }
    finally { stopping = busy = state.running = false; refresh(); }
  }
  async function createDataset() {
    if (busy) return;
    if (datasetId) return state.openDataset(datasetId);
    busy = true; refresh();
    try {
      const selected = shots.filter(s => s.output && s.selected);
      const form = new FormData();
      form.append('manifest', JSON.stringify({name: name.value.trim(), reference: ref.label,
        shots: selected.map(s => ({...s.output.metadata, number: s.number, title: s.title, caption: s.caption.trim()}))}));
      for (const s of selected) form.append('image', s.output.blob, 'shot-' + s.number + '.png');
      const result = await api('/api/datasets/generated/' + batchId, {method: 'POST', body: form});
      datasetId = result.id;
      toast('Created dataset with ' + result.count + ' images', 'success');
      state.openDataset(datasetId);
    } catch (e) { toast(e.message, 'error'); }
    finally { busy = false; refresh(); }
  }
  refresh();
  return state;
}
