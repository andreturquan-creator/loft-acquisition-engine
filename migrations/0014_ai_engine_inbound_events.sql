-- ai-engine: consumer receipts for `discovery.lead.captured`.
--
-- The ai-engine grades a lead as soon as discovery commits the capture fact, so
-- the scoring chain is fully asynchronous:
--   discovery.lead.captured -> ai_engine.evaluations -> ai-engine.lead.scored.
--
-- Receipts live in the ai-engine schema, never in shared.outbox_events: the
-- platform relay owns `published_at` and outreach has its own receipt ledger for
-- the same rows. Claiming uses `FOR UPDATE SKIP LOCKED`, so several ai-engine
-- instances can drain the outbox concurrently without double-scoring a lead.

CREATE TABLE ai_engine.event_receipts (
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
  ON ai_engine.event_receipts (status, next_attempt_at)
  WHERE status = 'failed';
