// Hashing and random values for the OAuth server. Codes and tokens are only ever stored
// as SHA-256 hex digests, the same digest the database computes for link codes.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256hex = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

/** URL-safe random string with `bytes` of entropy. */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');

/** "k7qm-4rtx " -> "K7QM4RTX": what the database hashed when it made the code. */
export const normalizeLinkCode = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** PKCE S256: base64url(sha256(verifier)) must equal the challenge (RFC 7636). */
export function verifyPkce(verifier, challenge) {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const expected = Buffer.from(createHash('sha256').update(verifier, 'ascii').digest('base64url'));
  const given = Buffer.from(String(challenge ?? ''));
  return expected.length === given.length && timingSafeEqual(expected, given);
}
