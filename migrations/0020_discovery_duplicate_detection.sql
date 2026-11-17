-- Duplicate-enquiry detection.
--
-- Idempotency keys only deduplicate when the client sends one. A homeowner who
-- reloads the form, or a browser that retries without the header, produced a
-- second lead, a second AI evaluation and a second automated follow-up.
--
-- `contact_fingerprint` is a tenant-scoped, one-way hash of the strongest
-- contact identifier (phone, else email). Intake looks for a recent lead with
-- the same fingerprint before inserting. It is intentionally NOT unique: a
-- genuine second enquiry months later must remain possible, so detection is a
-- bounded time-window lookup.
--
-- NULL is allowed for leads that carry neither a usable phone nor email, and
-- for rows captured before this column existed.

ALTER TABLE discovery.leads
  ADD COLUMN contact_fingerprint text
  CHECK (contact_fingerprint IS NULL OR contact_fingerprint ~ '^[0-9a-f]{64}$');

-- Supports the windowed lookup: tenant + fingerprint, most recent first.
CREATE INDEX leads_tenant_contact_fingerprint_idx
  ON discovery.leads (tenant_id, contact_fingerprint, captured_at DESC)
  WHERE contact_fingerprint IS NOT NULL;
