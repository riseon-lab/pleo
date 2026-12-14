// Models view: weights download, env management, launch/stop, delete.
import { api, onEvent } from '../api.js';
import { h, clear, toast, confirmModal, fmtBytes } from '../ui.js';
import { getApiKeys } from './settings.js';

export async function render(root) {
  root.append(h('div', { class: 'view-head' }, h('h1', {}, 'Models'),
    h('button', { class: 'btn ghost small', onclick: () => refresh() }, 'Refresh')));
  const grid = h('div', { class: 'model-grid' });
  root.append(grid);

  let data = null;
  let savedKeys = {};

  function r2Payload(keys = savedKeys) {
    return {
      endpoint: keys.r2_endpoint || null,
      bucket: keys.r2_bucket || null,
      access_key_id: keys.r2_access_key_id || null,
      secret_access_key: keys.r2_secret_access_key || null,
      hf_key: keys.hf_key || null,
    };
  }

  function hasR2() {
    if (data?.r2_env_configured) return true;
    const k = savedKeys || {};
    return Boolean(k.r2_endpoint && k.r2_bucket && k.r2_access_key_id && k.r2_secret_access_key);
  }

  async function refresh() {
    const [modelsData, keys] = await Promise.all([api('/api/models'), getApiKeys().catch(() => ({}))]);
    data = modelsData;
    savedKeys = keys || {};
    draw();
  }

  function draw() {
    clear(grid);
    for (const m of data.models) grid.append(card(m));
  }

  function chip(text, cls = '') { return h('span', { class: `badge ${cls}` }, text); }

  function card(m) {
    const chips = [];
    chips.push(chip({ edit: 'image edit', img2video: 'image → video', motion2video: 'motion → video', video2video: 'video → video', txt2img: 'txt2img' }[m.kind] || m.kind));
    if (data.mock) chips.push(chip('mock mode', 'warn'));
    else chips.push(
      { none: chip('env: none'), creating: chip('env: creating…', 'busy'), installing: chip('env: installing…', 'busy'), ready: chip('env: ready', 'ok'), error: chip('env: error', 'err') }[m.env] || chip(`env: ${m.env}`));
    const weightChip = {
      none: chip('weights: none'),
      downloading: chip(`weights: ${m.download?.progress ?? '…'}%`, 'busy'),
      mirroring: chip(`mirroring to R2: ${m.download?.progress ?? '…'}%`, 'busy'),
      downloaded: chip(m.weights_source === 'r2' ? 'weights: ready (R2)' : 'weights: ready', 'ok'),
    }[m.weights];
    if (weightChip) chips.push(weightChip);
    if (m.running) chips.push(chip(`running · ${m.runner_status}`, m.runner_status === 'busy' ? 'busy' : 'ok'));

    const r2Supported = !m.distilled_experts;
    const r2Ready = r2Supported && hasR2();
    const actions = [];
    if (m.weights === 'none') {
      if (r2Ready) {
        actions.push(h('button', { class: 'btn small', onclick: () => installFromR2(m) }, 'Install from R2'));
      }
      actions.push(h('button', { class: `btn small${r2Ready ? ' ghost' : ''}`, onclick: () => download(m) }, 'Download weights'));
    }
    if (!data.mock && m.env === 'none') {
      actions.push(h('button', { class: 'btn small ghost', onclick: () => act(`/api/envs/${m.id}/create`, 'Environment install started') }, 'Create env'));
    }
    if (!m.running) {
      actions.push(h('button', { class: 'btn small', onclick: () => launch(m) }, 'Launch'));
    } else {
      actions.push(h('button', { class: 'btn small ghost', onclick: () => act('/api/models/stop', 'Runner stopped') }, 'Stop'));
    }
    if (m.weights === 'downloaded' && r2Ready) {
      actions.push(h('button', {
        class: 'btn small ghost', onclick: async () => {
          if (await confirmModal('Mirror to R2', `Upload ${m.name} weights, preview decoder, and offline Python wheels to your private R2 bucket?`))
            mirrorToR2(m);
        },
      }, 'Mirror to R2'));
    }
    if (m.weights === 'downloaded') {
      actions.push(h('button', {
        class: 'btn small danger', onclick: async () => {
          if (await confirmModal('Delete weights', `Remove downloaded weights for ${m.name}? They can be re-downloaded.`))
            act(`/api/models/${m.id}/weights`, 'Weights deleted', 'DELETE');
        },
      }, 'Delete weights'));
    }
    if (!data.mock && ['ready', 'error'].includes(m.env)) {
      actions.push(h('button', {
        class: 'btn small ghost', onclick: async () => {
          if (await confirmModal('Delete environment', `Remove the virtual environment for ${m.name}?`))
            act(`/api/envs/${m.id}`, 'Environment deleted', 'DELETE');
        },
      }, 'Delete env'));
    }

    const detail = (m.weights === 'downloading' || m.weights === 'mirroring') && m.download?.detail
      ? h('p', { class: 'muted mono', style: 'font-size:12px' }, m.download.detail)
      : null;

    return h('div', { class: 'card model-card' },
      h('h3', {}, m.name),
      h('div', { class: 'repo mono' }, m.repo_id),
      h('div', { class: 'chips' }, chips),
      detail,
      m.notes ? h('p', { class: 'muted' }, m.notes) : null,
      h('div', { class: 'model-actions' }, actions));
  }

  async function act(path, okMsg, method = 'POST') {
    try { await api(path, { method }); toast(okMsg, 'success'); refresh(); }
    catch (e) { toast(e.message, 'error'); refresh(); }
  }

  async function download(m) {
    try {
      const keys = await getApiKeys();
      await api(`/api/models/${m.id}/download`, { method: 'POST', body: { hf_key: keys.hf_key || null } });
      toast(`Downloading ${m.name} weights…`);
      refresh();
    } catch (e) { toast(e.message, 'error'); }
  }

  async function installFromR2(m) {
    try {
      const keys = await getApiKeys();
      await api(`/api/models/${m.id}/r2/install`, { method: 'POST', body: r2Payload(keys) });
      toast(`Installing ${m.name} from R2 (weights + offline env)…`);
      refresh();
    } catch (e) { toast(e.message, 'error'); }
  }

  async function mirrorToR2(m) {
    try {
      const keys = await getApiKeys();
      await api(`/api/models/${m.id}/r2/mirror`, { method: 'POST', body: r2Payload(keys) });
      toast(`Mirroring ${m.name} to R2…`);
      refresh();
    } catch (e) { toast(e.message, 'error'); }
  }

  async function launch(m) {
    try {
      toast(`Launching ${m.name}… (first launch loads/downloads the model)`);
      await api(`/api/models/${m.id}/launch`, { method: 'POST', body: { hf_key: (await getApiKeys()).hf_key || null } });
      toast(`${m.name} is ready`, 'success');
      refresh();
    } catch (e) { toast(e.message, 'error'); refresh(); }
  }

  const off = onEvent((ev) => {
    if (ev.type === 'env' || ev.type === 'runner') refresh();
    if (ev.type === 'model_download') {
      if (ev.status === 'done') {
        toast(ev.mode === 'mirror' ? 'Mirror to R2 complete' : 'Model download complete', 'success');
        refresh();
      } else if (ev.status === 'error') {
        toast(`${ev.mode === 'mirror' ? 'R2 mirror' : 'Download'} failed: ${ev.detail}`, 'error');
        refresh();
      } else if (data) {
        const m = data.models.find(x => x.id === ev.model_id);
        if (m) {
          m.weights = ev.status === 'mirroring' ? 'mirroring' : 'downloading';
          const byteDetail = ev.total_bytes ? `${fmtBytes(ev.bytes)} / ${fmtBytes(ev.total_bytes)}` : '';
          m.download = { progress: ev.progress, detail: [ev.detail, byteDetail].filter(Boolean).join(' · ') };
          draw();
        }
      }
    }
  });

  await refresh();
  return off;
}
