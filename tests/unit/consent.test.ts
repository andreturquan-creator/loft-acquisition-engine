import { describe, expect, it } from 'vitest';
import {
  CONSENT_POLICIES,
  CURRENT_CONSENT_POLICY,
  SUPPORTED_CONSENT_VERSIONS,
  hashConsentText,
  resolveConsentPolicy,
} from '../../src/modules/discovery/domain/consent.js';

/**
 * Consent evidence.
 *
 * A stored consent version is only evidence if the wording behind it can be
 * produced and verified. These tests pin that contract: every policy carries a
 * hash of its own text, the hash is recomputable, and an unknown version is
 * refused rather than silently accepted.
 */
describe('consent policies', () => {
  it('stores a hash that matches its own text', () => {
    for (const policy of CONSENT_POLICIES) {
      expect(policy.textHash).toBe(hashConsentText(policy.text));
      expect(policy.textHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('never reuses a version identifier', () => {
    const versions = CONSENT_POLICIES.map((policy) => policy.version);
    expect(new Set(versions).size).toBe(versions.length);
  });

  it('exposes the current policy as the supported default', () => {
    expect(SUPPORTED_CONSENT_VERSIONS).toContain(CURRENT_CONSENT_POLICY.version);
    expect(resolveConsentPolicy(CURRENT_CONSENT_POLICY.version)).toBe(CURRENT_CONSENT_POLICY);
  });

  it('names the controller, the channels and the right to erasure', () => {
    const text = CURRENT_CONSENT_POLICY.text.toLowerCase();

    expect(text).toContain('loftbuild.os');
    expect(text).toContain('phone');
    expect(text).toContain('email');
    expect(text).toContain('deleted');
  });

  it('rejects a version that is not in the registry', () => {
    try {
      resolveConsentPolicy('1999-01');
      throw new Error('expected an unknown consent version to be rejected');
    } catch (error) {
      expect(error).toMatchObject({
        statusCode: 400,
        code: 'UNKNOWN_CONSENT_VERSION',
      });
    }
  });

  it('lists the supported versions on rejection so a client can recover', () => {
    try {
      resolveConsentPolicy('nope');
    } catch (error) {
      expect(error).toMatchObject({
        details: { field: 'consentVersion', supported: SUPPORTED_CONSENT_VERSIONS },
      });
    }
  });
});
