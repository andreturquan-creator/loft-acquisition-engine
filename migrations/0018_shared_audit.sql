-- Shared append-only audit trail.
--
-- Business-critical mutations (client provisioning, lead intake, stage changes,
-- appointments, quotations, deals, retention actions) write one row through the
-- `AuditLogger` port. Rows are never updated or deleted: an audit trail that can
-- be edited is not an audit trail.

CREATE TABLE shared.audit_log (
  id bigserial PRIMARY KEY,
  tenant_id uuid,
  actor_user_id text
    CHECK (actor_user_id IS NULL OR char_length(actor_user_id) BETWEEN 1 AND 255),
  action text NOT NULL CHECK (char_length(action) BETWEEN 1 AND 120),
  resource_type text NOT NULL CHECK (char_length(resource_type) BETWEEN 1 AND 80),
  resource_id text NOT NULL CHECK (char_length(resource_id) BETWEEN 1 AND 255),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  request_id text
    CHECK (request_id IS NULL OR char_length(request_id) BETWEEN 1 AND 128),
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_log_tenant_time_idx
  ON shared.audit_log (tenant_id, occurred_at DESC);
CREATE INDEX audit_log_action_time_idx
  ON shared.audit_log (action, occurred_at DESC);
CREATE INDEX audit_log_resource_idx
  ON shared.audit_log (resource_type, resource_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION shared.reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'shared.audit_log is append-only';
END;
$$;

CREATE TRIGGER audit_log_append_only
BEFORE UPDATE OR DELETE ON shared.audit_log
FOR EACH ROW
EXECUTE FUNCTION shared.reject_audit_mutation();
