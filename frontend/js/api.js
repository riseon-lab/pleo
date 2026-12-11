// API client + SSE event bus.

export function getToken() { return sessionStorage.getItem('pleo-token'); }
export function setToken(t) { t ? sessionStorage.setItem('pleo-token', t) : sessionStorage.removeItem('pleo-token'); }

let onUnauthorized = () => {};
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

export class ApiError extends Error {
  constructor(status, detail) { super(detail); this.status = status; }
}

async function handle(resp) {
  if (resp.status === 401) { onUnauthorized(); throw new ApiError(401, 'Not authenticated'); }
  if (!resp.ok) {
    let detail = resp.status === 413 ? 'Upload exceeds the server’s request size limit' : resp.statusText || 'Request failed';
    try {
      const error = (await resp.json()).detail;
      if (typeof error === 'string' && error.trim()) detail = error;
      if (Array.isArray(error)) detail = error.map(e => [e.loc?.join('.'), e.msg].filter(Boolean).join(' ')).join(', ') || detail;
    } catch { /* Proxies can return an empty body. */ }
    throw new ApiError(resp.status, detail + ' (HTTP ' + resp.status + ')');
  }
  return resp;
}

export async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const opts = { method, headers: { ...headers } };
  const token = getToken();
  if (token) opts.headers['Authorization'] = `Bearer ${token}`;
  if (body !== undefined) {
    if (body instanceof FormData) {
      opts.body = body;
    } else if (body instanceof ArrayBuffer || body instanceof Uint8Array || body instanceof Blob) {
      opts.body = body;
      opts.headers['Content-Type'] = 'application/octet-stream';
    } else {
      opts.body = JSON.stringify(body);
      opts.headers['Content-Type'] = 'application/json';
    }
  }
  const resp = await handle(await fetch(path, opts));
  const ct = resp.headers.get('content-type') || '';
  return ct.includes('json') ? resp.json() : resp;
}

export async function apiBlob(path) {
  const resp = await handle(await fetch(path, {
    headers: { Authorization: `Bearer ${getToken()}` },
  }));
  return resp;
}

// ---- SSE bus (fetch-based so the Bearer token stays in headers, never URLs) ----

const listeners = new Set();
let eventsAbort = null;
let reconnectTimer = null;

export function onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function dispatchEventData(raw) {
  let ev;
  try { ev = JSON.parse(raw); } catch { return; }
  for (const fn of listeners) { try { fn(ev); } catch (err) { console.error(err); } }
}

function waitAbortable(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => { clearTimeout(reconnectTimer); reconnectTimer = null; resolve(); };
    signal.addEventListener('abort', onAbort, { once: true });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
  });
}

export function connectEvents() {
  disconnectEvents();
  if (!getToken()) return;
  const ac = new AbortController();
  eventsAbort = ac;

  (async () => {
    let retryMs = 2000;
    while (!ac.signal.aborted) {
      const token = getToken();
      if (!token) return;
      try {
        const resp = await fetch('/api/events', {
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
          cache: 'no-store',
          signal: ac.signal,
        });
        if (resp.status === 401) {
          if (eventsAbort === ac) disconnectEvents();
          onUnauthorized();
          return;
        }
        if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let dataLines = [];

        while (!ac.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (line === '') {
              if (dataLines.length) {
                dispatchEventData(dataLines.join('\n'));
                dataLines = [];
              }
            } else if (line.startsWith(':')) {
              // heartbeat / comment
            } else if (line.startsWith('data:')) {
              dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
            } else if (line.startsWith('retry:')) {
              const n = Number(line.slice(6).trim());
              if (Number.isFinite(n) && n >= 500 && n <= 30000) retryMs = n;
            }
          }
        }
      } catch {
        // Transient network error or abort; reconnect below unless aborted.
      }
      if (ac.signal.aborted) return;
      await waitAbortable(retryMs, ac.signal);
    }
  })();
}

export function disconnectEvents() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (eventsAbort) { eventsAbort.abort(); eventsAbort = null; }
}
