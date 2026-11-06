-- Outreach module: message templates, cadences, enrolments and delivery ledger.
--
-- The scaffold in 0006_outreach.sql modelled campaigns and a prospect pipeline.
-- This migration keeps those tables but makes messages lead-centric: a scored
-- lead can receive an instant, templated touch without first belonging to a
-- campaign. Every reference to another schema stays a UUID (no cross-schema FK).

-- WhatsApp joins email and SMS as a first-class channel.
ALTER TABLE outreach.campaigns DROP CONSTRAINT campaigns_channel_check;
ALTER TABLE outreach.campaigns
  ADD CONSTRAINT campaigns_channel_check CHECK (channel IN ('email', 'sms', 'whatsapp'));

ALTER TABLE outreach.messages DROP CONSTRAINT messages_channel_check;
ALTER TABLE outreach.messages
  ADD CONSTRAINT messages_channel_check CHECK (channel IN ('email', 'sms', 'whatsapp'));

-- Campaign association is optional now; `prospect_id` is a legacy scaffold.
ALTER TABLE outreach.messages ALTER COLUMN campaign_id DROP NOT NULL;
ALTER TABLE outreach.messages ALTER COLUMN prospect_id DROP NOT NULL;

ALTER TABLE outreach.messages
  ADD COLUMN lead_id uuid,
  ADD COLUMN sequence_id uuid,
  ADD COLUMN sequence_step integer,
  ADD COLUMN template_id uuid,
  ADD COLUMN recipient text,
  -- Provider that accepted the message (sendgrid, twilio, whatsapp). The
  -- scaffold only had provider_message_id, but delivery receipts and audits
  -- need the provider name to disambiguate the id namespace.
  ADD COLUMN provider text,
  ADD COLUMN provider_template_name text,
  ADD COLUMN language text NOT NULL DEFAULT 'en',
  ADD COLUMN provider_parameters text[] NOT NULL DEFAULT '{}',
  ADD COLUMN idempotency_key text,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 5,
  ADD COLUMN next_attempt_at timestamptz,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN failure_code text,
  ADD COLUMN failure_reason text,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN failed_at timestamptz,
  ADD COLUMN replied_at timestamptz;

-- Backfill scaffolded rows (if any) so the NOT NULL constraints can be added on
-- an existing database. Rows created before this migration carry a synthetic
-- recipient and can never be dispatched, which is the safe outcome.
UPDATE outreach.messages SET recipient = 'legacy:' || id::text WHERE recipient IS NULL;
UPDATE outreach.messages
  SET idempotency_key = 'legacy:' || id::text
  WHERE idempotency_key IS NULL;

ALTER TABLE outreach.messages
  ALTER COLUMN recipient SET NOT NULL,
  ALTER COLUMN idempotency_key SET NOT NULL;

ALTER TABLE outreach.messages
  ADD CONSTRAINT messages_recipient_length
    CHECK (char_length(recipient) BETWEEN 3 AND 320),
  ADD CONSTRAINT messages_idempotency_key_length
    CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  ADD CONSTRAINT messages_max_attempts_range
    CHECK (max_attempts BETWEEN 1 AND 10),
  ADD CONSTRAINT messages_attempts_range
    CHECK (attempts >= 0 AND attempts <= max_attempts),
  ADD CONSTRAINT messages_sequence_step_positive
    CHECK (sequence_step IS NULL OR sequence_step >= 1),
  ADD CONSTRAINT messages_provider_parameters_limit
    CHECK (
      array_length(provider_parameters, 1) IS NULL
      OR array_length(provider_parameters, 1) <= 10
    ),
  ADD CONSTRAINT messages_language_format
    CHECK (language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  ADD CONSTRAINT messages_provider_length
    CHECK (provider IS NULL OR char_length(provider) BETWEEN 1 AND 40),
  ADD CONSTRAINT messages_failure_code_length
    CHECK (failure_code IS NULL OR char_length(failure_code) BETWEEN 1 AND 80);

-- Client retries and outbox replays resolve to the same message row.
CREATE UNIQUE INDEX messages_tenant_idempotency_uq
  ON outreach.messages (tenant_id, idempotency_key);
CREATE INDEX messages_due_idx
  ON outreach.messages (status, scheduled_for)
  WHERE status = 'queued';
CREATE INDEX messages_tenant_lead_created_idx
  ON outreach.messages (tenant_id, lead_id, created_at DESC);
CREATE INDEX messages_recipient_idx
  ON outreach.messages (channel, recipient, created_at DESC);
CREATE INDEX messages_tenant_sent_idx
  ON outreach.messages (tenant_id, sequence_id, sent_at DESC)
  WHERE sent_at IS NOT NULL;

CREATE TABLE outreach.message_templates (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  code text NOT NULL
    CHECK (code ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  name text NOT NULL
    CHECK (char_length(name) BETWEEN 1 AND 120),
  channel text NOT NULL
    CHECK (channel IN ('email', 'sms', 'whatsapp')),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'archived')),
  subject text,
  body text NOT NULL
    CHECK (char_length(body) BETWEEN 1 AND 20000),
  variables text[] NOT NULL DEFAULT '{}',
  provider_template_name text,
  language text NOT NULL DEFAULT 'en'
    CHECK (language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  version integer NOT NULL DEFAULT 1
    CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT message_templates_subject_by_channel CHECK (
    (channel = 'email' AND subject IS NOT NULL)
    OR (channel <> 'email' AND subject IS NULL)
  ),
  CONSTRAINT message_templates_provider_template_by_channel CHECK (
    (channel = 'whatsapp' AND provider_template_name IS NOT NULL)
    OR (channel <> 'whatsapp' AND provider_template_name IS NULL)
  )
);

CREATE UNIQUE INDEX message_templates_tenant_code_uq
  ON outreach.message_templates (tenant_id, code);
CREATE INDEX message_templates_tenant_channel_idx
  ON outreach.message_templates (tenant_id, channel, status);

CREATE TABLE outreach.sequences (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  code text NOT NULL
    CHECK (code ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  name text NOT NULL
    CHECK (char_length(name) BETWEEN 1 AND 120),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  daily_limit integer NOT NULL DEFAULT 50
    CHECK (daily_limit BETWEEN 1 AND 500),
  window_start_minute integer NOT NULL
    CHECK (window_start_minute BETWEEN 0 AND 1439),
  window_end_minute integer NOT NULL
    CHECK (window_end_minute BETWEEN 0 AND 1439),
  window_timezone text NOT NULL
    CHECK (char_length(window_timezone) BETWEEN 1 AND 64),
  trigger_min_warmth text
    CHECK (trigger_min_warmth IS NULL OR trigger_min_warmth IN ('hot', 'warm', 'cool', 'cold')),
  trigger_min_qualification text
    CHECK (
      trigger_min_qualification IS NULL
      OR trigger_min_qualification IN ('qualified', 'nurture', 'disqualified')
    ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sequences_window_distinct CHECK (window_start_minute <> window_end_minute)
);

CREATE UNIQUE INDEX sequences_tenant_code_uq
  ON outreach.sequences (tenant_id, code);
CREATE INDEX sequences_tenant_status_idx
  ON outreach.sequences (tenant_id, status, created_at);

CREATE TABLE outreach.sequence_steps (
  sequence_id uuid NOT NULL
    REFERENCES outreach.sequences (id) ON DELETE CASCADE,
  step_number integer NOT NULL
    CHECK (step_number BETWEEN 1 AND 10),
  tenant_id uuid NOT NULL,
  channel text NOT NULL
    CHECK (channel IN ('email', 'sms', 'whatsapp')),
  template_id uuid NOT NULL,
  delay_minutes integer NOT NULL
    CHECK (delay_minutes BETWEEN 0 AND 10080),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sequence_id, step_number)
);

CREATE INDEX sequence_steps_tenant_idx
  ON outreach.sequence_steps (tenant_id, sequence_id);

CREATE TABLE outreach.sequence_enrollments (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  sequence_id uuid NOT NULL
    REFERENCES outreach.sequences (id) ON DELETE CASCADE,
  lead_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'completed', 'stopped')),
  current_step integer NOT NULL
    CHECK (current_step >= 1),
  next_dispatch_at timestamptz NOT NULL,
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  stopped_reason text
    CHECK (stopped_reason IS NULL OR char_length(stopped_reason) BETWEEN 1 AND 200)
);

-- One lead is enrolled in a given cadence at most once, which is what makes a
-- replayed scored-lead event harmless.
CREATE UNIQUE INDEX sequence_enrollments_tenant_sequence_lead_uq
  ON outreach.sequence_enrollments (tenant_id, sequence_id, lead_id);
CREATE INDEX sequence_enrollments_due_idx
  ON outreach.sequence_enrollments (next_dispatch_at)
  WHERE status = 'active';
CREATE INDEX sequence_enrollments_tenant_lead_idx
  ON outreach.sequence_enrollments (tenant_id, lead_id, status);

CREATE TABLE outreach.event_receipts (
  event_id uuid PRIMARY KEY,
  consumer text NOT NULL,
  tenant_id uuid,
  event_type text NOT NULL,
  status text NOT NULL
    CHECK (status IN ('processing', 'failed', 'processed')),
  outcome text
    CHECK (outcome IS NULL OR outcome IN ('processed', 'ignored', 'invalid')),
  attempts integer NOT NULL DEFAULT 1
    CHECK (attempts >= 1),
  last_error text,
  received_at timestamptz NOT NULL,
  processed_at timestamptz,
  next_attempt_at timestamptz
);

CREATE INDEX event_receipts_retry_idx
  ON outreach.event_receipts (status, next_attempt_at)
  WHERE status = 'failed';

CREATE TABLE outreach.provider_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL
    CHECK (char_length(provider) BETWEEN 1 AND 40),
  provider_event_id text NOT NULL
    CHECK (char_length(provider_event_id) BETWEEN 1 AND 255),
  occurred_at timestamptz NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX provider_events_provider_event_uq
  ON outreach.provider_events (provider, provider_event_id);
CREATE INDEX provider_events_created_idx
  ON outreach.provider_events (created_at DESC);

CREATE TABLE outreach.suppressions (
  tenant_id uuid NOT NULL,
  channel text NOT NULL
    CHECK (channel IN ('email', 'sms', 'whatsapp')),
  recipient text NOT NULL
    CHECK (char_length(recipient) BETWEEN 3 AND 320),
  reason text NOT NULL
    CHECK (reason IN ('stop_keyword', 'hard_bounce', 'complaint', 'manual')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, channel, recipient)
);

CREATE INDEX suppressions_created_idx
  ON outreach.suppressions (created_at DESC);

CREATE TRIGGER message_templates_set_updated_at
BEFORE UPDATE ON outreach.message_templates
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER sequences_set_updated_at
BEFORE UPDATE ON outreach.sequences
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

CREATE TRIGGER sequence_enrollments_set_updated_at
BEFORE UPDATE ON outreach.sequence_enrollments
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();
