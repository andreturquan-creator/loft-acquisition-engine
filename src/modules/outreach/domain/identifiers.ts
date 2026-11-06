/**
 * Identifier predicates for the outreach bounded context.
 *
 * They are pure so every aggregate can reject malformed input before it reaches
 * a repository, and so a corrupted stored row can be distinguished from a bad
 * request by reusing the same predicates in the reconstitution path.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Provider identifiers are opaque but bounded; they must be safe to log. */
const PROVIDER_ID_PATTERN = /^[A-Za-z0-9._:@+-]{1,255}$/;

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Template and sequence codes are human-authored and safe in URLs and logs. */
const OUTREACH_CODE_PATTERN = /^[a-z][a-z0-9_.-]{1,63}$/;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function isProviderMessageId(value: string): boolean {
  return PROVIDER_ID_PATTERN.test(value);
}

export function isIdempotencyKey(value: string): boolean {
  return IDEMPOTENCY_KEY_PATTERN.test(value);
}

export function isOutreachCode(value: string): boolean {
  return OUTREACH_CODE_PATTERN.test(value);
}
