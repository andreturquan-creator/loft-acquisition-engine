import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signature primitives.
 *
 * Every comparison is constant-time and every provider event id is derived from
 * a hash of the exact received bytes, so a replayed webhook is detected even
 * when the provider does not send its own event id.
 */
export function hmacDigest(
  algorithm: 'sha1' | 'sha256',
  secret: string,
  payload: Buffer | string,
  encoding: 'base64' | 'hex',
): string {
  return createHmac(algorithm, secret).update(payload).digest(encoding);
}

export function secureEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }
  return timingSafeEqual(leftBuffer, rightBuffer);
}

export function bodyFingerprint(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/**
 * Keywords that must be treated as an opt-out even when the sender is a
 * provider-specific variant. Matching is case-insensitive on the whole message,
 * which is how carriers and WhatsApp surface a STOP.
 */
const STOP_KEYWORDS = new Set([
  'STOP',
  'STOPALL',
  'STOP ALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
  'OPT OUT',
  'OPTOUT',
]);

export function isOptOutKeyword(value: string): boolean {
  return STOP_KEYWORDS.has(value.trim().toUpperCase());
}
