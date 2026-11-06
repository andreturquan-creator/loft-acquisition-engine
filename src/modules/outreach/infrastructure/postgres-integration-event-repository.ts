import type { Database } from '../../../shared/index.js';
import { outreachDataCorrupt } from '../domain/errors.js';
import type {
  ClaimedIntegrationEvent,
  EventOutcome,
  InboundEventRecord,
  IntegrationEventRepository,
} from '../application/ports/integration-event-repository.js';
import {
  toDate,
  toInteger,
  toNullableText,
  toRecord,
  toText,
  type CorruptFactory,
} from './row-mapping.js';

const CORRUPT: CorruptFactory = (field) => outreachDataCorrupt(field);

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

/**
 * PostgreSQL adapter for the inbound outbox consumer.
 *
 * It never mutates `shared.outbox_events`: the relay owns `published_at` and
 * other consumers may still need the event. Instead, `outreach.event_receipts`
 * records what this consumer has claimed, which makes processing idempotent and
 * lets a failed event be retried without affecting anyone else.
 */
export class PostgresIntegrationEventRepository implements IntegrationEventRepository {
  constructor(private readonly database: Database) {}

  async claimPending(input: {
    readonly consumer: string;
    readonly eventTypes: readonly string[];
    readonly limit: number;
    readonly maxAttempts: number;
    readonly now: Date;
  }): Promise<readonly ClaimedIntegrationEvent[]> {
    if (input.eventTypes.length === 0) {
      return [];
    }

    const claimed = await this.database.query<ReceiptRow>(
      `INSERT INTO outreach.event_receipts (
         event_id, consumer, tenant_id, event_type, status, attempts, received_at
       )
       SELECT e.id, $1, e.tenant_id, e.event_type, 'processing', 1, $5
       FROM shared.outbox_events e
       LEFT JOIN outreach.event_receipts r
         ON r.event_id = e.id AND r.consumer = $1
       WHERE e.event_type = ANY($2::text[])
         AND e.available_at <= $5
         AND e.occurred_at > $5 - interval '14 days'
         AND (
           r.event_id IS NULL
           OR (
             r.status = 'failed'
             AND r.attempts < $4
             AND r.next_attempt_at IS NOT NULL
             AND r.next_attempt_at <= $5
           )
           -- Recover a receipt whose consumer crashed mid-processing: the
           -- original claim is treated as a lease that expires.
           OR (
             r.status = 'processing'
             AND r.received_at < $5 - interval '10 minutes'
           )
         )
       ORDER BY e.occurred_at ASC, e.id ASC
       LIMIT $3
       ON CONFLICT (event_id) DO UPDATE
         SET status = 'processing',
             attempts = outreach.event_receipts.attempts + 1,
             received_at = $5,
             next_attempt_at = NULL,
             last_error = NULL
         WHERE outreach.event_receipts.consumer = $1
           AND outreach.event_receipts.attempts < $4
           AND (
             outreach.event_receipts.status = 'failed'
             OR (
               outreach.event_receipts.status = 'processing'
               AND outreach.event_receipts.received_at < $5 - interval '10 minutes'
             )
           )
       RETURNING event_id, tenant_id, event_type, attempts`,
      [input.consumer, input.eventTypes, input.limit, input.maxAttempts, input.now],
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
      byId.set(toText(row.id, 'event.id', CORRUPT), mapEvent(row));
    }

    const result: ClaimedIntegrationEvent[] = [];
    for (const row of claimed.rows) {
      const event = byId.get(row.event_id);
      if (event === undefined) {
        // The outbox row disappeared between the claim and the read (retention
        // or manual cleanup). Nothing can be processed, so the receipt is
        // released for a later run rather than retried immediately.
        continue;
      }
      result.push({
        event,
        attempts: toInteger(row.attempts, 'event.attempts', CORRUPT),
      });
    }

    return result;
  }

  async complete(input: {
    readonly consumer: string;
    readonly eventId: string;
    readonly outcome: EventOutcome;
    readonly now: Date;
  }): Promise<void> {
    await this.database.query(
      `UPDATE outreach.event_receipts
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
      `UPDATE outreach.event_receipts
       SET status = 'failed',
           last_error = $3,
           next_attempt_at = $4,
           processed_at = NULL
       WHERE event_id = $1 AND consumer = $2`,
      [input.eventId, input.consumer, input.error.slice(0, MAX_ERROR_LENGTH), input.retryAt],
    );
  }
}

function mapEvent(row: OutboxRow): InboundEventRecord {
  return {
    id: toText(row.id, 'event.id', CORRUPT),
    tenantId: toNullableText(row.tenant_id, 'event.tenant_id', CORRUPT),
    eventType: toText(row.event_type, 'event.event_type', CORRUPT),
    payload: toRecord(row.payload, 'event.payload', CORRUPT),
    occurredAt: toDate(row.occurred_at, 'event.occurred_at', CORRUPT),
  };
}
