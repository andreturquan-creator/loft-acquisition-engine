import { describe, expect, it } from 'vitest';
import { contactFingerprint } from '../../src/modules/discovery/domain/contact-fingerprint.js';

/**
 * Duplicate-enquiry detection depends on two people with the same number
 * hashing identically, and two different people never doing so.
 */
describe('contactFingerprint', () => {
  const tenantId = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';

  it('normalises formatting differences in a phone number', () => {
    const a = contactFingerprint({ tenantId, phone: '07700 900123', email: null });
    const b = contactFingerprint({ tenantId, phone: '07700900123', email: null });
    const c = contactFingerprint({ tenantId, phone: '(07700) 900-123', email: null });

    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('treats a +44 number and its national form as the same contact', () => {
    const national = contactFingerprint({ tenantId, phone: '07700900123', email: null });
    const international = contactFingerprint({ tenantId, phone: '+44 7700 900123', email: null });

    expect(international).toBe(national);
  });

  it('is case-insensitive for email addresses', () => {
    const lower = contactFingerprint({ tenantId, phone: null, email: 'sam@example.com' });
    const mixed = contactFingerprint({ tenantId, phone: null, email: '  Sam@Example.COM ' });

    expect(lower).not.toBeNull();
    expect(mixed).toBe(lower);
  });

  it('scopes the fingerprint to the tenant so contacts are not correlatable', () => {
    const a = contactFingerprint({
      tenantId: '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f',
      phone: null,
      email: 'sam@example.com',
    });
    const b = contactFingerprint({
      tenantId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      phone: null,
      email: 'sam@example.com',
    });

    expect(a).not.toBe(b);
  });

  it('prefers the phone number over the email address', () => {
    const both = contactFingerprint({ tenantId, phone: '07700900123', email: 'sam@example.com' });
    const phoneOnly = contactFingerprint({ tenantId, phone: '07700900123', email: null });

    expect(both).toBe(phoneOnly);
  });

  it('returns null when there is no usable identifier', () => {
    expect(contactFingerprint({ tenantId, phone: null, email: null })).toBeNull();
    expect(contactFingerprint({ tenantId, phone: '123', email: null })).toBeNull();
  });

  it('produces a SHA-256 hex digest', () => {
    const value = contactFingerprint({ tenantId, phone: '07700900123', email: null });
    expect(value).toMatch(/^[0-9a-f]{64}$/);
  });
});
