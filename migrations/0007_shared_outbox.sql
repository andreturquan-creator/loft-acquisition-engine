-- Durable integration events.
-- A future transactional-outbox adapter writes business changes and events in
-- the same transaction; a relay publishes them to subscribers.

CREATE TABLE shared.outbox_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text
);

CREATE INDEX outbox_events_pending_idx
  ON shared.outbox_events (available_at, occurred_at)
  WHERE published_at IS NULL;
