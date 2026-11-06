-- Shared outbox: index the consumer access path.
--
-- The outreach consumer filters by event type and occurred_at and never marks
-- `published_at`, because that column belongs to the relay and other consumers
-- may still need the event.

CREATE INDEX IF NOT EXISTS outbox_events_type_occurred_idx
  ON shared.outbox_events (event_type, occurred_at)
  WHERE published_at IS NULL;
