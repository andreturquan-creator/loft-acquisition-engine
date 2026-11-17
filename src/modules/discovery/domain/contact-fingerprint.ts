import { createHash } from 'node:crypto';

/**
 * Contact fingerprint for duplicate-enquiry detection.
 *
 * A homeowner who reloads the form, or submits twice with a different
 * idempotency key, previously produced two leads, two AI evaluations and two
 * automated follow-ups. Idempotency keys only help when the client sends one;
 * the server needs its own notion of "the same person asked again".
 *
 * The fingerprint is a salted SHA-256 of the tenant plus the strongest
 * identifier available (phone, else email). It is:
 *
 * - **tenant-scoped**, so the same person is not correlatable across clients;
 * - **one-way**, so it adds no new personal data to the database;
 * - **normalised**, so `07700 900123`, `07700900123` and `+44 7700 900123`
 *   converge where they can.
 *
 * It is deliberately *not* a unique key: a genuine second enquiry months later
 * must still be possible, which is why detection is a time-window lookup rather
 * than a constraint.
 */

const PHONE_MIN_DIGITS = 7;
const EMAIL_MIN_LENGTH = 5;

function normalisePhone(phone: string | null): string {
  if (phone === null) {
    return '';
  }
  const stripped = phone.replace(/[^0-9+]/g, '');
  // Treat +447700900123 and 07700900123 as the same UK number.
  if (stripped.startsWith('+44')) {
    return `0${stripped.slice(3)}`;
  }
  return stripped;
}

function normaliseEmail(email: string | null): string {
  return email === null ? '' : email.trim().toLowerCase();
}

export function contactFingerprint(input: {
  readonly tenantId: string;
  readonly email: string | null;
  readonly phone: string | null;
}): string | null {
  const phone = normalisePhone(input.phone);
  const email = normaliseEmail(input.email);

  const kind = phone.length >= PHONE_MIN_DIGITS ? 'phone' : email.length >= EMAIL_MIN_LENGTH ? 'email' : null;
  if (kind === null) {
    return null;
  }

  const value = kind === 'phone' ? phone : email;
  return createHash('sha256').update(`${input.tenantId}:${kind}:${value}`, 'utf8').digest('hex');
}
