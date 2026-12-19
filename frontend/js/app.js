// App shell: boot/auth gate, router, sidebar.
import { api, setToken, getToken, setUnauthorizedHandler, connectEvents, disconnectEvents } from './api.js';
import * as cryp from './crypto.js';
import { getUI, saveUI } from './state.js';
import { h, clear, toast } from './ui.js';
import { icon } from './studio/icons.js';
import * as running from './views/running.js';
import * as models from './views/models.js';
import * as assets from './views/assets.js';
import * as loras from './views/loras.js';
import * as settings from './views/settings.js';
import * as datastudio from './views/datastudio.js';
import * as training from './views/training.js';
import * as upscale from './views/upscale.js';

const ROUTES = [
  { path: 'running', label: 'Create', icon: 'running', view: running },
  { path: 'character-swap', label: 'Character Swap', icon: 'swap', view: { render: root => running.render(root, 'character-swap') } },
  { path: 'cars', label: 'Car studio', icon: 'cars', view: { render: root => running.render(root, 'cars') } },
  { path: 'upscale', label: 'Upscale', icon: 'upscale', view: upscale },
  { path: 'models', label: 'Models', icon: 'models', view: models },
  { path: 'assets', label: 'Library', icon: 'assets', view: assets },
  { path: 'loras', label: 'LoRA library', icon: 'loras', view: loras },
  { path: 'data-studio', label: 'Data Studio', icon: 'data', view: datastudio },
  { path: 'training', label: 'Training', icon: 'training', view: training },
];

const bootEl = document.getElementById('boot');
const bootBody = document.getElementById('boot-body');
const appEl = document.getElementById('app');

setUnauthorizedHandler(() => {
  setToken(null);
  disconnectEvents();
  showLoginGate();
});

// ---------------- Auth gate ----------------

async function boot() {
  try {
    const meta = await (await fetch('/api/auth/meta')).json();
    if (!meta.exists) return showSignup();
    const hasStoredKey = await cryp.loadStoredKey();
    if (getToken() && hasStoredKey) {
      try {
        await api('/api/settings/status');
        return enterApp();
      } catch { /* stale token */ }
    }
    showLogin(meta);
  } catch (e) {
    clear(bootBody).append(
      h('p', { class: 'muted' }, `Cannot reach the backend (${e.message}). Retrying…`));
    setTimeout(boot, 2000);
  }
}

function showLoginGate() {
  appEl.hidden = true;
  bootEl.style.display = 'flex';
  boot();
}

function authForm({ title, hint, confirm, onSubmit }) {
  const pass = h('input', { type: 'password', placeholder: 'Password', autocomplete: confirm ? 'new-password' : 'current-password' });
  const pass2 = confirm ? h('input', { type: 'password', placeholder: 'Confirm password', autocomplete: 'new-password' }) : null;
  const err = h('p', { class: 'muted', style: 'color:var(--danger);min-height:1.2em', role: 'alert' });
  const btn = h('button', { type: 'submit', class: 'btn', style: 'width:100%' }, title);

  let genUI = null;
  if (confirm) {
    const genCode = h('code', { class: 'auth-gen-code' });
    const copyBtn = h('button', { type: 'button', class: 'auth-aux-btn' }, 'Copy');
    const genNote = h('p', { class: 'muted auth-gen-note' }, 'Save this key in your password manager — it cannot be recovered.');
    const genBox = h('div', { class: 'auth-gen-box', hidden: true },
      h('div', { class: 'auth-gen-top' }, genCode, copyBtn),
      genNote);

    const copyKey = async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
        return true;
      } catch {
        return false;
      }
    };
    copyBtn.onclick = () => { if (genCode.textContent) copyKey(genCode.textContent); };

    const genBtn = h('button', {
      type: 'button',
      class: 'auth-aux-btn',
      onclick: async () => {
        const key = cryp.generateStrongKey();
        pass.value = key;
        pass2.value = key;
        err.textContent = '';
        genCode.textContent = key;
        genBox.hidden = false;
        const copied = await copyKey(key);
        genNote.textContent = copied
          ? 'Copied to clipboard — save this key in your password manager before continuing.'
          : 'Copy and save this key in your password manager — it cannot be recovered.';
      },
    }, 'Generate strong key');

    pass.addEventListener('input', () => {
      if (!genBox.hidden && pass.value !== genCode.textContent) {
        genBox.hidden = true;
        genCode.textContent = '';
      }
    });

    genUI = h('div', { class: 'auth-gen-wrap' },
      h('div', { class: 'auth-gen-row' }, genBtn),
      genBox);
  }

  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (!pass.value) return;
      if (confirm && pass.value.length < 12) { err.textContent = 'Use at least 12 characters, or generate a strong key.'; return; }
      if (confirm && pass.value !== pass2.value) { err.textContent = 'Passwords do not match.'; return; }
      btn.disabled = true;
      btn.textContent = 'Deriving key…';
      try { await onSubmit(pass.value); }
      catch (ex) { err.textContent = ex.message; btn.disabled = false; btn.textContent = title; }
    },
  },
    h('p', { class: 'muted' }, hint),
    h('label', { class: 'field' }, pass),
    confirm ? h('label', { class: 'field' }, pass2) : null,
    genUI,
    err, btn);
  clear(bootBody).append(form);
  pass.focus();
}

function showSignup() {
  authForm({
    title: 'Create account',
    confirm: true,
    hint: 'First boot. Your password derives the key that encrypts everything — it is never sent to the server and cannot be recovered.',
    onSubmit: async (password) => {
      const salt = cryp.randomSaltB64();
      const iterations = 600000;
      const authKey = await cryp.deriveAndActivate(password, salt, iterations);
      const res = await api('/api/auth/signup', { method: 'POST', body: { salt, iterations, auth_key: authKey } });
      setToken(res.token);
      enterApp();
    },
  });
}

function showLogin(meta) {
  authForm({
    title: 'Unlock',
    confirm: false,
    hint: 'Enter your password to decrypt your workspace.',
    onSubmit: async (password) => {
      const authKey = await cryp.deriveAndActivate(password, meta.salt, meta.iterations);
      const res = await api('/api/auth/login', { method: 'POST', body: { auth_key: authKey } });
      setToken(res.token);
      enterApp();
    },
  });
}

// ---------------- Shell ----------------

let currentPath = null;
let currentCleanup = null;

function enterApp() {
  clear(bootBody);
  bootEl.style.display = 'none';
  appEl.hidden = false;
  connectEvents();
  buildSidebar();
  if (getUI().collapsed) appEl.classList.add('collapsed');
  window.addEventListener('hashchange', route);
  route();
}

function setNavigationOpen(expanded) {
  appEl.classList.toggle('nav-open', expanded);
  const toggle = document.getElementById('collapse-btn');
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.textContent = expanded ? 'Close' : 'Menu';
}

function buildSidebar() {
  const nav = clear(document.getElementById('side-nav'));
  for (const r of ROUTES) {
    const item = h('button', { class: 'nav-item', dataset: { path: r.path }, onclick: () => { setNavigationOpen(false); location.hash = `#/${r.path}`; } });
    item.append(icon({ running: 'sparkles', swap: 'camera', cars: 'car', upscale: 'zoom-in', models: 'box', assets: 'photo', loras: 'adjustments', data: 'database', training: 'school' }[r.icon]));
    item.append(h('span', { class: 'nav-label' }, r.label));
    nav.append(item);
  }
  const foot = clear(document.getElementById('side-foot'));
  const sItem = h('button', { class: 'nav-item', 'aria-label': 'Settings', dataset: { path: 'settings' }, onclick: () => { setNavigationOpen(false); location.hash = '#/settings'; } });
  sItem.append(icon('settings'));
  sItem.append(h('span', { class: 'nav-label' }, 'Settings'));
  foot.append(sItem);
  document.getElementById('collapse-btn').onclick = () => {
    setNavigationOpen(!appEl.classList.contains('nav-open'));
  };
  document.getElementById('sidebar').onkeydown = event => {
    if (event.key === 'Escape' && appEl.classList.contains('nav-open')) {
      event.preventDefault();
      setNavigationOpen(false);
      document.getElementById('collapse-btn').focus();
    }
  };
}

async function route() {
  const path = (location.hash.replace(/^#\//, '') || getUI().route || 'running').split('?')[0];
  const entry = path === 'settings'
    ? { path: 'settings', view: settings }
    : ROUTES.find(r => r.path === path) || ROUTES[0];
  if (currentPath === entry.path) return;
  if (currentCleanup) { try { currentCleanup(); } catch { } currentCleanup = null; }
  currentPath = entry.path;
  setNavigationOpen(false);
  viewType(entry.path);
  saveUI({ route: entry.path });
  document.querySelectorAll('.nav-item').forEach(el =>
    el.classList.toggle('active', el.dataset.path === entry.path));
  const previousView = document.getElementById('view');
  const view = previousView.cloneNode(false);
  previousView.replaceWith(view);
  try {
    const cleanup = await entry.view.render(view, entry.planned);
    if (view.isConnected) currentCleanup = cleanup || null;
    else cleanup?.();
  } catch (e) {
    if (!view.isConnected) return;
    console.error(e);
    view.append(h('div', { class: 'card' }, h('h2', {}, 'Something went wrong'), h('p', { class: 'muted' }, e.message)));
    toast(e.message, 'error');
  }
}

function viewType(path) { document.body.classList.toggle('is-studio', ['running', 'cars', 'character-swap', 'upscale'].includes(path)); }

export function logoutAndReload() {
  api('/api/auth/logout', { method: 'POST' }).catch(() => { });
  setToken(null);
  cryp.clearKey().finally(() => location.reload());
}

boot();
