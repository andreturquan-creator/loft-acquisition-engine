-- CRM module: commercial pipeline, appointments, quotations and deals.
--
-- Tenant ids and lead ids are logical references (no cross-schema foreign keys).
-- Every table is tenant-scoped and every repository query filters by tenant_id
-- first. The pipeline stage is the commercial journey, deliberately separate
-- from `discovery.leads.status`, which remains the outreach-facing lead state.
--
-- Money is stored in integer pence (GBP). `pg` returns int4 as a JS number, so
-- totals stay exact without bigint string coercion.

CREATE SCHEMA IF NOT EXISTS crm;

CREATE TABLE crm.lead_pipelines (
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  stage text NOT NULL DEFAULT 'new'
    CHECK (stage IN (
      'new', 'contacted', 'qualified', 'appointment_booked', 'quoted', 'won', 'lost'
    )),
  -- Attribution is copied from the lead when the pipeline row is projected.
  -- It is immutable in practice (a lead's source never changes) and lets the
  -- funnel and CPA queries stay inside crm.*.
  source text NOT NULL DEFAULT 'website'
    CHECK (source IN ('facebook', 'website', 'manual')),
  campaign_id text,
  campaign_key text,
  captured_at timestamptz NOT NULL,
  stage_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, lead_id),
  CONSTRAINT lead_pipelines_campaign_id_length
    CHECK (campaign_id IS NULL OR char_length(campaign_id) BETWEEN 1 AND 255),
  CONSTRAINT lead_pipelines_campaign_key_length
    CHECK (campaign_key IS NULL OR char_length(campaign_key) BETWEEN 1 AND 100)
);

CREATE INDEX lead_pipelines_stage_idx
  ON crm.lead_pipelines (tenant_id, stage, stage_changed_at DESC);
CREATE INDEX lead_pipelines_campaign_idx
  ON crm.lead_pipelines (tenant_id, campaign_key);
CREATE INDEX lead_pipelines_captured_idx
  ON crm.lead_pipelines (tenant_id, captured_at DESC);

CREATE TABLE crm.lead_stage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  from_stage text
    CHECK (from_stage IS NULL OR from_stage IN (
      'new', 'contacted', 'qualified', 'appointment_booked', 'quoted', 'won', 'lost'
    )),
  to_stage text NOT NULL
    CHECK (to_stage IN (
      'new', 'contacted', 'qualified', 'appointment_booked', 'quoted', 'won', 'lost'
    )),
  actor_user_id text NOT NULL CHECK (char_length(actor_user_id) BETWEEN 1 AND 255),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 500),
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX lead_stage_events_lead_idx
  ON crm.lead_stage_events (tenant_id, lead_id, occurred_at DESC);
CREATE INDEX lead_stage_events_tenant_idx
  ON crm.lead_stage_events (tenant_id, occurred_at DESC);

CREATE TABLE crm.appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  kind text NOT NULL DEFAULT 'site_survey'
    CHECK (kind IN ('site_survey', 'design_consultation', 'callback', 'other')),
  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'completed', 'cancelled', 'no_show')),
  scheduled_for timestamptz NOT NULL,
  duration_minutes integer NOT NULL DEFAULT 60
    CHECK (duration_minutes BETWEEN 15 AND 480),
  location text CHECK (location IS NULL OR char_length(location) BETWEEN 1 AND 300),
  notes text CHECK (notes IS NULL OR char_length(notes) BETWEEN 1 AND 2000),
  assigned_user_id text CHECK (
    assigned_user_id IS NULL OR char_length(assigned_user_id) BETWEEN 1 AND 255
  ),
  created_by text NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 255),
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancellation_reason text CHECK (
    cancellation_reason IS NULL OR char_length(cancellation_reason) BETWEEN 1 AND 500
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX appointments_tenant_scheduled_idx
  ON crm.appointments (tenant_id, scheduled_for);
CREATE INDEX appointments_tenant_lead_idx
  ON crm.appointments (tenant_id, lead_id, scheduled_for DESC);
CREATE INDEX appointments_tenant_status_idx
  ON crm.appointments (tenant_id, status, scheduled_for);

CREATE TABLE crm.quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 60),
  amount_cents integer NOT NULL CHECK (amount_cents BETWEEN 0 AND 100000000),
  currency text NOT NULL DEFAULT 'GBP' CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'accepted', 'declined', 'expired')),
  valid_until date,
  notes text CHECK (notes IS NULL OR char_length(notes) BETWEEN 1 AND 2000),
  created_by text NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 255),
  sent_at timestamptz,
  accepted_at timestamptz,
  declined_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quotations_tenant_id_uq UNIQUE (tenant_id, id)
);

CREATE UNIQUE INDEX quotations_tenant_reference_uq
  ON crm.quotations (tenant_id, reference);
CREATE INDEX quotations_tenant_lead_idx
  ON crm.quotations (tenant_id, lead_id, created_at DESC);
CREATE INDEX quotations_tenant_status_idx
  ON crm.quotations (tenant_id, status, created_at DESC);

CREATE TABLE crm.deals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  quotation_id uuid,
  value_cents integer NOT NULL CHECK (value_cents BETWEEN 0 AND 100000000),
  currency text NOT NULL DEFAULT 'GBP' CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'won', 'lost')),
  expected_close_date date,
  loss_reason text CHECK (loss_reason IS NULL OR char_length(loss_reason) BETWEEN 1 AND 500),
  created_by text NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 255),
  won_at timestamptz,
  lost_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- One commercial opportunity per lead.
  CONSTRAINT deals_tenant_lead_uq UNIQUE (tenant_id, lead_id),
  CONSTRAINT deals_quotation_fk
    FOREIGN KEY (tenant_id, quotation_id) REFERENCES crm.quotations (tenant_id, id)
);

CREATE INDEX deals_tenant_status_idx
  ON crm.deals (tenant_id, status, created_at DESC);

CREATE TRIGGER lead_pipelines_set_updated_at
BEFORE UPDATE ON crm.lead_pipelines
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER appointments_set_updated_at
BEFORE UPDATE ON crm.appointments
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER quotations_set_updated_at
BEFORE UPDATE ON crm.quotations
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER deals_set_updated_at
BEFORE UPDATE ON crm.deals
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
