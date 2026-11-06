import { AppError, type Database } from '../../../shared/index.js';
import type {
  ClaimedInboundEvent,
  InboundEventOutcome,
  InboundEventRecord,
  InboundEventRepository,
} from '../application/ports/inbound-event-repository.js';

interface ReceiptRow extends Record<string, unknown> {
  readonly event_id: string;
  readonly tenant_id: string | null;
  readonly event_type: string;
  readonly attempts: number | string;
}

interface OutboxRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string | null;
  readonly event_type: string;
  readonly payload: unknown;
  readonly occurred_at: Date | string;
}

const MAX_ERROR_LENGTH = 500;

function corrupt(field: string): AppError {
  return new AppError(`Stored integration event has an invalid ${field}`, {
    statusCode: 500,
    code: 'INTEGRATION_EVENT_CORRUPT',
    details: { field },
  });
}

function toText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw corrupt(field);
  }
  return value;
}

function toNullableText(value: unknown, field: string): string | null {
  if (value === null) {
    return null;
  }
  return toText(value, field);
}

function toInteger(value: unknown, field: string): number {
  const candidate = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(candidate)) {
    throw corrupt(field);
  }
  return candidate;
}

function toDate(value: unknown, field: string): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw corrupt(field);
  }
  return date;
}

function toRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw corrupt(field);
  }
  return value as Record<string, unknown>;
}

function mapEvent(row: OutboxRow): InboundEventRecord {
  return {
    id: toText(row.id, 'event.id'),
    tenantId: toNullableText(row.tenant_id, 'event.tenant_id'),
    eventType: toText(row.event_type, 'event.event_type'),
    payload: toRecord(row.payload, 'event.payload'),
    occurredAt: toDate(row.occurred_at, 'event.occurred_at'),
  };
}

/**
 * PostgreSQL receipt ledger for the ai-engine's inbound outbox consumer.
 *
 * The claim is a single statement built around `FOR UPDATE SKIP LOCKED`, so N
 * ai-engine instances can drain the outbox concurrently: each row is locked by
 * exactly one claimant and skipped by the rest instead of blocking. The receipt
 * insert doubles as the lease, and a crashed consumer's `processing` receipt is
 * reclaimable after ten minutes.
 */
export class PostgresInboundEventRepository implements InboundEventRepository {
  constructor(private readonly database: Database) {}

  async claimPending(input: {
    readonly consumer: string;
    readonly eventTypes: readonly string[];
    readonly limit: number;
    readonly maxAttempts: number;
    readonly now: Date;
  }): Promise<readonly ClaimedInboundEvent[]> {
    if (input.eventTypes.length === 0) {
      return [];
    }

    const claimed = await this.database.query<ReceiptRow>(
      `WITH candidates AS (
         SELECT e.id
         FROM shared.outbox_events e
         LEFT JOIN ai_engine.event_receipts r
           ON r.event_id = e.id AND r.consumer = $1
         WHERE e.event_type = ANY($2::text[])
           AND e.available_at <= $4
           AND e.occurred_at > $4 - interval '14 days'
           AND (
             r.event_id IS NULL
             OR (
               r.status = 'failed'
               AND r.attempts < $3
               AND r.next_attempt_at IS NOT NULL
               AND r.next_attempt_at <= $4
             )
             OR (
               r.status = 'processing'
               AND r.received_at < $4 - interval '10 minutes'
             )
           )
         ORDER BY e.occurred_at ASC, e.id ASC
         LIMIT $5
       ),
       locked AS (
         SELECT e.id, e.tenant_id, e.event_type
         FROM shared.outbox_events e
         JOIN candidates c ON c.id = e.id
         FOR UPDATE OF e SKIP LOCKED
       )
       INSERT INTO ai_engine.event_receipts (
         event_id, consumer, tenant_id, event_type, status, attempts, received_at
       )
       SELECT l.id, $1, l.tenant_id, l.event_type, 'processing', 1, $4
       FROM locked l
       ON CONFLICT (event_id) DO UPDATE
         SET status = 'processing',
             attempts = ai_engine.event_receipts.attempts + 1,
             received_at = $4,
             next_attempt_at = NULL,
             last_error = NULL
         WHERE ai_engine.event_receipts.consumer = $1
           AND ai_engine.event_receipts.attempts < $3
           AND (
             ai_engine.event_receipts.status = 'failed'
             OR (
               ai_engine.event_receipts.status = 'processing'
               AND ai_engine.event_receipts.received_at < $4 - interval '10 minutes'
             )
           )
       RETURNING event_id, tenant_id, event_type, attempts`,
      [input.consumer, input.eventTypes, input.maxAttempts, input.now, input.limit],
    );

    if (claimed.rows.length === 0) {
      return [];
    }

    const ids = claimed.rows.map((row) => row.event_id);
    const events = await this.database.query<OutboxRow>(
      `SELECT id, tenant_id, event_type, payload, occurred_at
       FROM shared.outbox_events
       WHERE id = ANY($1::uuid[])`,
      [ids],
    );

    const byId = new Map<string, InboundEventRecord>();
    for (const row of events.rows) {
      byId.set(toText(row.id, 'event.id'), mapEvent(row));
    }

    const result: ClaimedInboundEvent[] = [];
    for (const row of claimed.rows) {
      const event = byId.get(row.event_id);
      if (event === undefined) {
        continue;
      }
      result.push({
        event,
        attempts: toInteger(row.attempts, 'event.attempts'),
      });
    }
    return result;
  }

  async complete(input: {
    readonly consumer: string;
    readonly eventId: string;
    readonly outcome: InboundEventOutcome;
    readonly now: Date;
  }): Promise<void> {
    await this.database.query(
      `UPDATE ai_engine.event_receipts
       SET status = 'processed',
           outcome = $3,
           processed_at = $4,
           next_attempt_at = NULL,
           last_error = NULL
       WHERE event_id = $1 AND consumer = $2`,
      [input.eventId, input.consumer, input.outcome, input.now],
    );
  }

  async fail(input: {
    readonly consumer: string;
    readonly eventId: string;
    readonly error: string;
    readonly retryAt: Date;
    readonly now: Date;
  }): Promise<void> {
    await this.database.query(
      `UPDATE ai_engine.event_receipts
       SET status = 'failed',
           last_error = $3,
           next_attempt_at = $4,
           processed_at = NULL
       WHERE event_id = $1 AND consumer = $2`,
      [input.eventId, input.consumer, input.error.slice(0, MAX_ERROR_LENGTH), input.retryAt],
    );
  }
}
