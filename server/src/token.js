// Verify-challenge tokens (ARCHITECTURE.md section 5.1 step 2).
//
// Token format: "BQDQS-XXXXXXXX" where the 8 chars are Crockford base32
// (40 bits of entropy). Crockford base32 excludes I, L, O and U.

export const TOKEN_PREFIX = 'BQDQS-';
export const TOKEN_BODY_LENGTH = 8; // 8 chars x 5 bits = 40 bits

// Crockford base32 alphabet: 0-9, A-Z minus I, L, O, U.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// Strict format check for inbound tokens (verify endpoint).
export const TOKEN_RE = /^BQDQS-[0-9A-HJKMNP-TV-Z]{8}$/;

/** True when the string is a well-formed challenge token. */
export function isValidToken(token) {
  return typeof token === 'string' && TOKEN_RE.test(token);
}

/**
 * Generate a challenge token from 5 random bytes (40 bits), Crockford
 * base32-encoded into 8 characters.
 *
 * @param {(bytes: Uint8Array) => Uint8Array} [rand] entropy source
 *   (defaults to crypto.getRandomValues; injectable for deterministic tests)
 * @returns {string} e.g. "BQDQS-7K3M9QZR"
 */
export function generateToken(rand = (bytes) => crypto.getRandomValues(bytes)) {
  const bytes = new Uint8Array(5);
  rand(bytes);
  const chars = [];
  let value = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      chars.push(ALPHABET[(value >> bits) & 31]);
    }
  }
  return TOKEN_PREFIX + chars.join('');
}