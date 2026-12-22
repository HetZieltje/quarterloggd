// Canonical request strings and ECDSA P-256 / SHA-256 signing helpers
// (ARCHITECTURE.md sections 5.1 and 5.2).
//
// Pure logic only: WebCrypto + string handling, no worker-only APIs, so the
// same module runs under node:test and inside workerd.

import { isValidSiteUserId } from './validation.js';

const encoder = new TextEncoder();

/** Hex-encode a Uint8Array. */
export function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** sha256hex of raw bytes, lowercase hex string. */
export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(digest));
}

/** sha256hex of a string (UTF-8). */
export async function sha256HexOfString(str) {
  return sha256Hex(encoder.encode(str));
}

/** sha256hex("") - the body hash used for bodyless requests (DELETE/GET). */
export function emptyBodyHash() {
  // Precomputed sha256 of the empty string; stable across runtimes.
  return 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
}

/** Normalize a body into bytes: null/undefined -> empty, string -> UTF-8. */
export function bodyToBytes(body) {
  if (body == null) return new Uint8Array(0);
  if (typeof body === 'string') return encoder.encode(body);
  return body;
}

/**
 * Normalize an origin exactly as the client does (background/identity.js):
 * reduce to the bare origin via new URL(s).origin, guarded against an opaque
 * 'null' origin, falling back to a trailing-slash strip for unparseable
 * strings. Both sides must produce the identical seventh canonical line for
 * the same input (a serverUrl carrying a path reduces to its bare origin).
 */
export function normalizeOrigin(origin) {
  const raw = String(origin || '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.origin && parsed.origin !== 'null') return parsed.origin;
  } catch { /* not an absolute URL: keep the trailing-slash strip below */ }
  return raw.replace(/\/+$/, '');
}

/**
 * Build the request-signing canonical string (section 5.2):
 *
 *   canonical = METHOD \n pathAndQuery \n bodyHash \n timestamp \n nonce \n deviceId
 *             [\n origin]
 *   bodyHash  = sha256hex(rawBody); sha256hex("") for bodyless requests
 *
 * The client appends normalizeOrigin(serverUrl) when it signs (every production
 * request does), so a signature is not portable between servers: an origin
 * allowed as serverUrl could otherwise replay it against production. The
 * verifying server rebuilds the same string from its own normalized origin.
 * The verifying server accepts EITHER arity (auth.js tries the seven-field
 * form, then the six-field legacy form for pre-origin clients); the choice
 * is fixed by the request's fields, never guessed.
 * Callers that sign against a bare origin omit it, keeping the six-field
 * canonical those tests assert.
 *
 * @param {object} parts
 * @param {string} parts.method        HTTP method (uppercased here)
 * @param {string} parts.pathAndQuery  path + query exactly as sent on the wire
 * @param {Uint8Array|string|null} parts.body raw body (null for bodyless)
 * @param {string|number} parts.timestamp epoch ms, as sent in X-QS-Timestamp
 * @param {string} parts.nonce
 * @param {string} parts.deviceId
 * @param {string} [parts.origin]  server origin to bind the signature to
 * @param {string} [parts.bodyHash]  precomputed sha256hex of the body; skips
 *   re-hashing when the caller already hashed the exact signed bytes
 * @returns {Promise<string>}
 */
export async function buildRequestCanonical(parts) {
  const bodyHash = parts.bodyHash != null ? String(parts.bodyHash) : await sha256Hex(bodyToBytes(parts.body));
  const lines = [
    String(parts.method).toUpperCase(),
    parts.pathAndQuery,
    bodyHash,
    String(parts.timestamp),
    parts.nonce,
    parts.deviceId,
  ];
  if (parts.origin !== undefined && parts.origin !== null && String(parts.origin) !== '') {
    lines.push(normalizeOrigin(parts.origin));
  }
  return lines.join('\n');
}

/**
 * Build the verify-signing canonical string (section 5.1 step 4):
 *
 *   verifyCanonical = "QS-VERIFY" \n token \n deviceId
 *                     [\n siteUserId] \n serverOrigin
 *
 * siteUserId is the optional Backloggd numeric user id (positive safe
 * integer). It is omitted entirely when absent or invalid, keeping the
 * four-line form byte-identical to the original canonical and to
 * background/identity.js canonicalVerify.
 *
 * @returns {string}
 */
export function buildVerifyCanonical(token, deviceId, serverOrigin, siteUserId) {
  // Normalized like the request canonical: the client signs
  // normalizeOrigin(serverUrl), so a path-carrying QS_SERVER_ORIGIN must
  // reduce to its bare origin here too or every verify fails.
  const lines = ['QS-VERIFY', String(token), String(deviceId)];
  if (isValidSiteUserId(siteUserId)) lines.push(String(siteUserId));
  lines.push(normalizeOrigin(serverOrigin));
  return lines.join('\n');
}

/**
 * Verify canonical with the two destructive unsigned body fields bound in:
 *
 *   "QS-VERIFY" \n token \n deviceId [\n siteUserId] \n carrier \n claim \n serverOrigin
 *
 * carrier selects the reader and claimNewAccount forks a new account, but
 * neither was covered by the original canonical, so a captured verify could
 * be replayed with either field changed. claim is '1' when set, '0'
 * otherwise. Legacy origin-bearing and origin-less forms stay accepted only
 * for a default request (bio carrier, no claim), where neither field can
 * change behavior.
 */
export function buildVerifyCanonicalBound(
  token,
  deviceId,
  serverOrigin,
  siteUserId,
  carrier,
  claimNewAccount,
) {
  const lines = ['QS-VERIFY', String(token), String(deviceId)];
  if (isValidSiteUserId(siteUserId)) lines.push(String(siteUserId));
  lines.push(String(carrier));
  lines.push(claimNewAccount ? '1' : '0');
  lines.push(normalizeOrigin(serverOrigin));
  return lines.join('\n');
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

const ECDSA_ALG = { name: 'ECDSA', hash: 'SHA-256' };

// A P-256 ECDSA signature is ~70-72 DER bytes (~96 base64 chars). Anything far
// beyond that is malformed input; reject it before atob allocates for it.
// Exported so auth.js can shed over-long signatures before any ECDSA work.
export const MAX_SIGNATURE_B64_LENGTH = 256;

/** Import an EC P-256 public JWK for verification. Throws on malformed keys. */
export async function importPublicKey(jwk) {
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'verify',
  ]);
}

/** Import an EC P-256 private JWK (or CryptoKey) for signing. */
export async function importPrivateKey(jwk) {
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
  ]);
}

/**
 * Verify base64(ECDSA-P256-SHA256(canonical)) against a public JWK.
 * Returns false for any malformed input instead of throwing.
 */
export async function verifySignature(jwk, canonical, signatureB64) {
  try {
    if (
      typeof signatureB64 !== 'string' ||
      signatureB64.length === 0 ||
      signatureB64.length > MAX_SIGNATURE_B64_LENGTH
    ) {
      return false;
    }
    const key = await importPublicKey(jwk);
    const sig = base64ToBytes(signatureB64);
    const data = encoder.encode(canonical);
    return await crypto.subtle.verify(ECDSA_ALG, key, sig, data);
  } catch {
    return false;
  }
}

/** Sign a canonical string with a private key (or private JWK); returns base64. */
export async function signCanonical(key, canonical) {
  const k =
    typeof key === 'object' && key.kty
      ? await importPrivateKey(key)
      : key;
  const sig = await crypto.subtle.sign(ECDSA_ALG, k, encoder.encode(canonical));
  return bytesToBase64(new Uint8Array(sig));
}

/** Generate a fresh non-extractable-exportable EC P-256 keypair (tests/clients). */
export async function generateKeyPair() {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
}

/** Export a CryptoKey to a public JWK object. */
export async function exportPublicJwk(key) {
  return crypto.subtle.exportKey('jwk', key);
}

/** Export a CryptoKey to a private JWK object. */
export async function exportPrivateJwk(key) {
  return crypto.subtle.exportKey('jwk', key);
}