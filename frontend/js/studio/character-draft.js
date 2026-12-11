// Drafts are scoped to this browser tab. Images and prompts use the vault key.
import { encryptBytes, decryptBytes, encryptJSON, decryptJSON } from '../crypto.js';

let database;
function open() {
  if (!database) database = new Promise((resolve, reject) => {
    const req = indexedDB.open('pleo-character-drafts', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('drafts');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { database = undefined; reject(req.error); };
  });
  return database;
}

function completed(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Browser storage unavailable'));
  });
}

export async function writeDraft(id, state, files) {
  const [db, header, images] = await Promise.all([open(), encryptJSON(state, 'draft-state'),
    Promise.all(files.map(async ([key, blob]) => [key, blob && await encryptBytes(await blob.arrayBuffer(), 'draft-image')]))]);
  const tx = db.transaction('drafts', 'readwrite');
  const store = tx.objectStore('drafts');
  store.put(header, id + '/state');
  for (const [key, bytes] of images) {
    if (bytes) store.put(bytes, id + '/' + key);
    else store.delete(id + '/' + key);
  }
  await completed(tx);
}

function range(id) {
  return IDBKeyRange.bound(id + '/', id + '/\uffff');
}

export async function readDraft(id) {
  const db = await open();
  const tx = db.transaction('drafts');
  const store = tx.objectStore('drafts');
  const keys = store.getAllKeys(range(id));
  const values = store.getAll(range(id));
  await completed(tx);
  const entries = new Map(keys.result.map((k, i) => [k.slice(id.length + 1), values.result[i]]));
  if (!entries.has('state')) return null;
  const state = await decryptJSON(entries.get('state'), 'draft-state');
  async function image(key, type) {
    if (!entries.has(key)) throw new Error('Draft image missing from this browser');
    return new Blob([await decryptBytes(entries.get(key), 'draft-image')], {type});
  }
  return {state, image};
}

export async function clearDraft(id) {
  const db = await open();
  const tx = db.transaction('drafts', 'readwrite');
  tx.objectStore('drafts').delete(range(id));
  await completed(tx);
}
