import { randomBytes } from 'node:crypto';

/** 9 bytes encode to exactly 12 base64url characters, with no padding. */
const PUBLIC_ID_BYTES = 9;

/** Every generated identifier is a 12-character url-safe token (TD-11). */
export const PUBLIC_ID_LENGTH = 12;
export const PUBLIC_ID_PATTERN = /^[A-Za-z0-9_-]{12}$/;

/**
 * Externally visible video identifier — random bytes from `node:crypto`
 * encoded as `base64url`, which emits neither `+`, `/`, nor `=` and so adds no
 * dependency and no exposure to the Node 25 `engines` mismatch affecting
 * nanoid v6 (TD-11).
 */
export function generatePublicId(): string {
  return randomBytes(PUBLIC_ID_BYTES).toString('base64url');
}
