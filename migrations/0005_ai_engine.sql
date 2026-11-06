-- AI engine module: qualification records and model metadata.
-- prospect_id is a logical reference to discovery.prospects; no cross-schema FK.

CREATE TABLE ai_engine.evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  prospect_id uuid NOT NULL,
  model text NOT NULL,
  prompt_version text NOT NULL,
  score numeric(5, 2) NOT NULL CHECK (score >= 0 AND score <= 100),
  qualification text NOT NULL
    CHECK (qualification IN ('qualified', 'nurture', 'disqualified')),
  rationale text NOT NULL,
  input_tokens integer CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens integer CHECK (output_tokens IS NULL OR output_tokens >= 0),
  raw_response jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX evaluations_tenant_prospect_idx
  ON ai_engine.evaluations (tenant_id, prospect_id, created_at DESC);
CREATE INDEX evaluations_tenant_qualification_idx
  ON ai_engine.evaluations (tenant_id, qualification, score DESC);
