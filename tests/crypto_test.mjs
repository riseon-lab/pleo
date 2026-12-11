// Mirrors frontend/js/crypto-worker.js logic 1:1 using WebCrypto in Node,
// verifying derivation + AES-GCM blob roundtrip and cross-checking the
// auth-key against an independent Python implementation.
import { webcrypto as crypto } from 'node:crypto';

const ENC_INFO = new TextEncoder().encode('pleo-enc-v1');
const AUTH_INFO = new TextEncoder().encode('pleo-auth-v1');
const LEGACY_VERSION = 1;
const VERSION = 2;

function buildAad(version, context = '') {
  const ctx = context ? new TextEncoder().encode(String(context)) : new Uint8Array(0);
  const aad = new Uint8Array(1 + ctx.length);
  aad[0] = version;
  aad.set(ctx, 1);
  return aad;
}

async function derive(password, saltB64, iterations) {
  const salt = Uint8Array.from(atob(saltB64), c => c.charCodeAt(0));
  const passKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, passKey, 256);
  const hkdfKey = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const encKey = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(16), info: ENC_INFO },
    hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const authBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(16), info: AUTH_INFO }, hkdfKey, 256);
  return { encKey, authKeyB64: Buffer.from(authBits).toString('base64') };
}

async function encryptV1(key, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  const out = new Uint8Array(1 + 12 + ct.length);
  out[0] = LEGACY_VERSION; out.set(iv, 1); out.set(ct, 13);
  return out;
}

async function encrypt(key, data, aad = '') {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = buildAad(VERSION, aad);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, data));
  const out = new Uint8Array(1 + 12 + ct.length);
  out[0] = VERSION; out.set(iv, 1); out.set(ct, 13);
  return out;
}

async function decrypt(key, buf, aad = '') {
  if (buf.length < 1 + 12 + 16) throw new Error('invalid ciphertext');
  const iv = buf.slice(1, 13);
  const ct = buf.slice(13);
  if (buf[0] === VERSION) {
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: buildAad(VERSION, aad) }, key, ct));
  }
  if (buf[0] === LEGACY_VERSION) {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
  }
  throw new Error('bad version');
}

async function rejects(fn) {
  try { await fn(); return false; } catch { return true; }
}

const password = 'correct horse battery staple';
const saltB64 = 'AAECAwQFBgcICQoLDA0ODw=='; // fixed vector 00..0f
const iterations = 600000;

const { encKey, authKeyB64 } = await derive(password, saltB64, iterations);
console.log('authKeyB64:', authKeyB64);

// v2 roundtrip with AAD
const plain = crypto.getRandomValues(new Uint8Array(60000));
const blob = await encrypt(encKey, plain.slice().buffer, 'asset-blob');
const back = await decrypt(encKey, blob, 'asset-blob');
const same = Buffer.compare(Buffer.from(plain), Buffer.from(back)) === 0;
console.log('v2 roundtrip byte-exact:', same);
console.log('blob overhead bytes:', blob.length - plain.length, '(expect 29 = 1 ver + 12 iv + 16 tag)');

// tamper detection (ciphertext, version downgrade, and wrong AAD context)
const tampered = blob.slice(); tampered[40] ^= 0xff;
const ctRejected = await rejects(() => decrypt(encKey, tampered, 'asset-blob'));
console.log('tampered ciphertext rejected:', ctRejected);

const downgraded = blob.slice(); downgraded[0] = LEGACY_VERSION;
const downgradeRejected = await rejects(() => decrypt(encKey, downgraded, 'asset-blob'));
console.log('version downgrade rejected:', downgradeRejected);

const wrongAadRejected = await rejects(() => decrypt(encKey, blob, 'keys'));
console.log('wrong AAD context rejected:', wrongAadRejected);

// legacy v1 compatibility + v1->v2 spoof rejection
const legacyBlob = await encryptV1(encKey, plain.slice().buffer);
const legacyBack = await decrypt(encKey, legacyBlob, 'asset-blob');
const legacySame = Buffer.compare(Buffer.from(plain), Buffer.from(legacyBack)) === 0;
console.log('legacy v1 decrypt compatible:', legacySame);

const upgraded = legacyBlob.slice(); upgraded[0] = VERSION;
const upgradeRejected = await rejects(() => decrypt(encKey, upgraded, 'asset-blob'));
console.log('v1->v2 spoof rejected:', upgradeRejected);

// wrong password yields different auth key (and can't decrypt)
const other = await derive('wrong password', saltB64, iterations);
console.log('wrong password -> different authKey:', other.authKeyB64 !== authKeyB64);
const wrongRejected = await rejects(() => decrypt(other.encKey, blob, 'asset-blob'));
console.log('wrong key cannot decrypt:', wrongRejected);

if (!same || !ctRejected || !downgradeRejected || !wrongAadRejected || !legacySame || !upgradeRejected || !wrongRejected) {
  process.exit(1);
}
