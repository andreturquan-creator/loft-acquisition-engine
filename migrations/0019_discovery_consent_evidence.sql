-- Consent evidence for first-party enquiries.
--
-- Milestone 1 stored `consent_version` as an opaque client-supplied string and
-- nothing else, so the platform could not demonstrate what a homeowner had
-- actually agreed to (UK GDPR Art. 7). A version only becomes evidence if the
-- wording behind it can be produced and verified.
--
-- `consent_text_hash` holds the SHA-256 of the canonical policy text for the
-- recorded version (see src/modules/discovery/domain/consent.ts). The pair
-- (consent_version, consent_text_hash) lets an auditor recompute the hash from
-- the policy registry and prove which statement was accepted.
--
-- Existing rows keep a NULL hash on purpose: their true wording is not
-- recoverable, and backfilling a current hash against a historical version
-- would fabricate evidence rather than preserve it.

ALTER TABLE discovery.leads
  ADD COLUMN consent_text_hash text
  CHECK (consent_text_hash IS NULL OR consent_text_hash ~ '^[0-9a-f]{64}$');

COMMENT ON COLUMN discovery.leads.consent_text_hash IS
  'SHA-256 of the canonical consent policy text for consent_version; NULL when the evidence predates versioned policies.';
