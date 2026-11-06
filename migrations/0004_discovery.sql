-- Discovery module: ideal-customer profiles, discovery runs and prospects.
-- tenant_id is a logical reference only. Prospect IDs may be published as events.

CREATE TABLE discovery.runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  criteria jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX runs_tenant_status_idx ON discovery.runs (tenant_id, status, created_at DESC);

CREATE TABLE discovery.prospects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  run_id uuid REFERENCES discovery.runs (id) ON DELETE SET NULL,
  source text NOT NULL,
  external_ref text,
  full_name text,
  email text,
  phone text,
  postcode text,
  property_type text,
  status text NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'enriched', 'qualified', 'disqualified', 'converted', 'archived')),
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX prospects_tenant_status_idx
  ON discovery.prospects (tenant_id, status, created_at DESC);
CREATE INDEX prospects_tenant_postcode_idx
  ON discovery.prospects (tenant_id, postcode);
CREATE UNIQUE INDEX prospects_source_ref_uq
  ON discovery.prospects (tenant_id, source, external_ref)
  WHERE external_ref IS NOT NULL;

CREATE TRIGGER runs_set_updated_at
BEFORE UPDATE ON discovery.runs
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER prospects_set_updated_at
BEFORE UPDATE ON discovery.prospects
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
