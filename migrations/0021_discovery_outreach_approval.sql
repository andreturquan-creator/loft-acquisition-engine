-- Outreach approval gate.
--
-- The public enquiry endpoint is unauthenticated: anyone who knows a tenant
-- slug can submit a name and a phone number. Previously that submission was
-- scored and then messaged automatically within seconds, so the endpoint could
-- be used to send tenant-branded SMS or email to a third party.
--
-- A lead now enters automated outreach only once it has been approved. Website
-- enquiries start unapproved and are approved by a tenant member; Facebook
-- leads are approved on capture because their provenance is a signed webhook
-- from Meta rather than an open form.
--
-- NULL means "not approved". Existing rows are therefore unapproved by default,
-- which fails closed for anything captured before this migration.

ALTER TABLE discovery.leads
  ADD COLUMN outreach_approved_at timestamptz,
  ADD COLUMN outreach_approved_by uuid;

-- Supports the review queue: unapproved leads for a tenant, newest first.
CREATE INDEX leads_awaiting_outreach_approval_idx
  ON discovery.leads (tenant_id, captured_at DESC)
  WHERE outreach_approved_at IS NULL AND redacted_at IS NULL;

COMMENT ON COLUMN discovery.leads.outreach_approved_at IS
  'When the lead was cleared for automated outreach; NULL blocks enrolment.';
COMMENT ON COLUMN discovery.leads.outreach_approved_by IS
  'The tenant user who approved outreach; NULL for verified provider sources.';
