import { createHash } from 'node:crypto';
import { AppError } from '../../../shared/index.js';

/**
 * Canonical consent policies.
 *
 * A homeowner's consent is only evidence if the exact words they agreed to can
 * be produced later. The platform previously stored whatever string the client
 * sent as `consentVersion`, which proves nothing: the client could invent a
 * version, or change the text behind a version that already existed.
 *
 * Each policy is versioned and its text is hashed with SHA-256. Intake:
 *
 * 1. rejects a version that is not in this registry (`UNKNOWN_CONSENT_VERSION`);
 * 2. stores the hash of the canonical text alongside the lead.
 *
 * Audit and support can therefore recompute the hash from this file and prove
 * which statement a homeowner accepted. Changing the wording requires a new
 * version — editing an existing policy would invalidate every hash already
 * stored against it, which `consent.test.ts` guards against.
 */

export interface ConsentPolicy {
  /** Stable identifier stored on the lead as `consent_version`. */
  readonly version: string;
  /** The exact wording presented to the homeowner. */
  readonly text: string;
  /** SHA-256 of `text`, stored on the lead as `consent_text_hash`. */
  readonly textHash: string;
}

function definePolicy(version: string, text: string): ConsentPolicy {
  return {
    version,
    text,
    textHash: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}

/**
 * The current policy. UK GDPR Art. 7 requires that consent be demonstrable, so
 * the wording names the controller, the channels and the right to erasure.
 */
export const CURRENT_CONSENT_POLICY: ConsentPolicy = definePolicy(
  '2026-11',
  [
    'By submitting this enquiry I agree that LoftBuild.os and the loft conversion',
    'specialist handling my enquiry may contact me by phone, email or SMS about it.',
    'I understand my details will be used to assess my loft conversion, arrange a',
    'survey and prepare a quotation, and that I can ask for my personal data to be',
    'deleted at any time. I have read the privacy notice.',
  ].join(' '),
);

/** Every policy a submitted enquiry may reference. */
export const CONSENT_POLICIES: readonly ConsentPolicy[] = [CURRENT_CONSENT_POLICY];

export const SUPPORTED_CONSENT_VERSIONS: readonly string[] = CONSENT_POLICIES.map(
  (policy) => policy.version,
);

/**
 * Resolves the policy a submission claims to have accepted.
 *
 * An unknown or stale version is a client error, not a silent acceptance: intake
 * must not record consent against wording the platform cannot produce.
 */
export function resolveConsentPolicy(version: string): ConsentPolicy {
  const policy = CONSENT_POLICIES.find((candidate) => candidate.version === version);
  if (policy === undefined) {
    throw new AppError('The consent version submitted is not recognised', {
      statusCode: 400,
      code: 'UNKNOWN_CONSENT_VERSION',
      details: {
        field: 'consentVersion',
        supported: SUPPORTED_CONSENT_VERSIONS,
      },
    });
  }
  return policy;
}

/** Recomputes the hash of a policy's text; used by tests and audit tooling. */
export function hashConsentText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
