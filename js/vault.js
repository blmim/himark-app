/**
 * Login gate + encryption at rest (WebCrypto only, no dependencies).
 *
 * - verifyLogin(): checks username + password against a salted PBKDF2 hash (no plaintext password in the code).
 * - deriveKey(): derives an AES-GCM key from the password (different salt), used to encrypt the GitHub token,
 *   AI key and the cached catalog in localStorage. The key lives in memory only and is dropped on lock.
 *
 * This is a screen lock + at-rest encryption for the device. The real protection of the data is the private
 * GitHub repository and the read-only token.
 */

export const GATE_USER = "admin";
const GATE_SALT = "hm-gate-v1";
const GATE_ITER = 210000;
// PBKDF2-SHA256(password, GATE_SALT, GATE_ITER) as hex. Regenerate with tools/make-gate-hash.mjs.
export const GATE_HASH = "8c44dde3a9cbcafde1da261df83cb899f74dff67e2e86414cd18e53c3d07bd70";

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = globalThis.crypto.subtle;

const toB64 = (buf) => {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toHex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

async function pbkdf2(password, salt, iterations, usage) {
  const base = await subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits", "deriveKey"]);
  const params = { name: "PBKDF2", salt, iterations, hash: "SHA-256" };
  if (usage === "bits") return subtle.deriveBits(params, base, 256);
  return subtle.deriveKey(params, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function gateHash(password) {
  return toHex(await pbkdf2(password, enc.encode(GATE_SALT), GATE_ITER, "bits"));
}

/** Constant-time-ish string compare. */
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function verifyLogin(user, password, expectedHash = GATE_HASH) {
  const userOk = String(user || "").trim().toLowerCase() === GATE_USER;
  const hashOk = same(await gateHash(String(password ?? "")), expectedHash); // always hash, so timing doesn't reveal the username
  return userOk && hashOk;
}

export function newSalt() {
  return toB64(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

export function deriveKey(password, saltB64) {
  return pbkdf2(password, fromB64(saltB64), 250000, "key");
}

export async function seal(key, value) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(value)));
  return `${toB64(iv)}.${toB64(ct)}`;
}

export async function open(key, sealed) {
  const [iv, ct] = String(sealed).split(".");
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) }, key, fromB64(ct));
  return JSON.parse(dec.decode(pt));
}
