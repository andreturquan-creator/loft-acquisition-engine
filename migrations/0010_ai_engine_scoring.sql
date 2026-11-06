-- AI engine: deterministic lead-warmth scoring.
--
-- The module owns `ai_engine.*`. `lead_id` is a logical reference to
-- `discovery.leads`; there is deliberately no cross-schema foreign key. The
-- outbox rows written alongside evaluations live in `shared.outbox_events`.

CREATE TABLE ai_engine.scoring_configurations (
  tenant_id uuid PRIMARY KEY,
  version integer NOT NULL CHECK (version >= 1),
  property_weight integer NOT NULL CHECK (property_weight BETWEEN 0 AND 100),
  timeline_weight integer NOT NULL CHECK (timeline_weight BETWEEN 0 AND 100),
  budget_weight integer NOT NULL CHECK (budget_weight BETWEEN 0 AND 100),
  hot_threshold integer NOT NULL CHECK (hot_threshold BETWEEN 0 AND 100),
  warm_threshold integer NOT NULL CHECK (warm_threshold BETWEEN 0 AND 100),
  cool_threshold integer NOT NULL CHECK (cool_threshold BETWEEN 0 AND 100),
  qualified_threshold integer NOT NULL CHECK (qualified_threshold BETWEEN 0 AND 100),
  nurture_threshold integer NOT NULL CHECK (nurture_threshold BETWEEN 0 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scoring_configurations_weights_sum
    CHECK (property_weight + timeline_weight + budget_weight = 100),
  CONSTRAINT scoring_configurations_warmth_order
    CHECK (hot_threshold >= warm_threshold AND warm_threshold >= cool_threshold AND cool_threshold >= 1),
  CONSTRAINT scoring_configurations_qualification_order
    CHECK (qualified_threshold >= nurture_threshold)
);

CREATE TRIGGER scoring_configurations_set_updated_at
BEFORE UPDATE ON ai_engine.scoring_configurations
FOR EACH ROW
EXECUTE FUNCTION shared.set_updated_at();

-- Extend the scaffolded evaluations table with the deterministic rubric inputs,
-- outputs and idempotency metadata. Defaults backfill any pre-existing scaffold
-- rows; they are dropped immediately so every new insert must supply a value.
ALTER TABLE ai_engine.evaluations
  ALTER COLUMN prospect_id DROP NOT NULL,
  ADD COLUMN lead_id uuid,
  ADD COLUMN warmth text NOT NULL DEFAULT 'cold',
  ADD COLUMN confidence integer NOT NULL DEFAULT 0,
  ADD COLUMN property_type text NOT NULL DEFAULT 'other',
  ADD COLUMN timeline text NOT NULL DEFAULT 'unknown',
  ADD COLUMN budget_cents integer,
  ADD COLUMN budget_band text NOT NULL DEFAULT 'unknown',
  ADD COLUMN breakdown jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN configuration_version integer NOT NULL DEFAULT 1,
  ADD COLUMN request_hash text NOT NULL DEFAULT repeat('0', 64),
  ADD COLUMN idempotency_key text;

ALTER TABLE ai_engine.evaluations
  ALTER COLUMN warmth DROP DEFAULT,
  ALTER COLUMN confidence DROP DEFAULT,
  ALTER COLUMN property_type DROP DEFAULT,
  ALTER COLUMN timeline DROP DEFAULT,
  ALTER COLUMN budget_band DROP DEFAULT,
  ALTER COLUMN breakdown DROP DEFAULT,
  ALTER COLUMN configuration_version DROP DEFAULT,
  ALTER COLUMN request_hash DROP DEFAULT;

ALTER TABLE ai_engine.evaluations
  ADD CONSTRAINT evaluations_lead_subject_required
    CHECK (lead_id IS NOT NULL OR prospect_id IS NOT NULL),
  ADD CONSTRAINT evaluations_warmth_valid
    CHECK (warmth IN ('hot', 'warm', 'cool', 'cold')),
  ADD CONSTRAINT evaluations_confidence_range
    CHECK (confidence BETWEEN 0 AND 100),
  ADD CONSTRAINT evaluations_property_type_valid
    CHECK (property_type IN ('detached', 'semi_detached', 'terraced', 'bungalow', 'flat', 'other')),
  ADD CONSTRAINT evaluations_timeline_valid
    CHECK (timeline IN (
      'immediate', 'within_3_months', 'within_6_months', 'within_12_months',
      'beyond_12_months', 'unknown'
    )),
  ADD CONSTRAINT evaluations_budget_cents_range
    CHECK (budget_cents IS NULL OR budget_cents BETWEEN 0 AND 100000000),
  ADD CONSTRAINT evaluations_budget_band_valid
    CHECK (budget_band IN ('under_20k', '20k_40k', '40k_60k', '60k_plus', 'unknown')),
  ADD CONSTRAINT evaluations_breakdown_object
    CHECK (jsonb_typeof(breakdown) = 'object'),
  ADD CONSTRAINT evaluations_configuration_version_non_negative
    CHECK (configuration_version >= 0),
  ADD CONSTRAINT evaluations_request_hash_format
    CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT evaluations_idempotency_key_length
    CHECK (idempotency_key IS NULL OR char_length(idempotency_key) BETWEEN 1 AND 128);

-- Client retries with the same idempotency key resolve to the original
-- evaluation; concurrent duplicates are rejected by the database, not by a
-- check-then-insert race in the service.
CREATE UNIQUE INDEX evaluations_tenant_idempotency_uq
  ON ai_engine.evaluations (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX evaluations_tenant_created_idx
  ON ai_engine.evaluations (tenant_id, created_at DESC);
CREATE INDEX evaluations_tenant_lead_idx
  ON ai_engine.evaluations (tenant_id, lead_id, created_at DESC);
