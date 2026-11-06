import type { Database, DatabaseExecutor } from '../../../shared/index.js';
import type { Channel } from '../domain/channel.js';
import { messageDataCorrupt } from '../domain/errors.js';
import { OutboundMessage, type DeliveryState } from '../domain/outbound-message.js';
import type {
  ClaimDueOptions,
  MessageInsertOutcome,
  MessageListOptions,
  MessageMutation,
  OutboundMessageRepository,
} from '../application/ports/outbound-message-repository.js';
import type { OutboxEventRecord } from '../application/ports/outbox.js';
import { messageFailedOutbox } from '../application/outbox-factory.js';
import {
  toDate,
  toInteger,
  toNullableDate,
  toNullableText,
  toText,
  toStringArray,
  type CorruptFactory,
} from './row-mapping.js';

export const MESSAGE_COLUMNS = `id, tenant_id, lead_id, campaign_id, channel, recipient, subject,
  body, status, template_id, sequence_id, sequence_step, idempotency_key, provider,
  provider_message_id, provider_template_name, language, provider_parameters, attempts,
  max_attempts, scheduled_for, next_attempt_at, locked_until, failure_code, failure_reason,
  sent_at, delivered_at, failed_at, replied_at, created_at, updated_at`;

const MESSAGE_COLUMNS_ALIASED = MESSAGE_COLUMNS.split(',')
  .map((column) => `m.${column.trim()}`)
  .join(', ');

const CORRUPT: CorruptFactory = (field) => messageDataCorrupt(field);

export interface OutboundMessageRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly lead_id: string;
  readonly campaign_id: string | null;
  readonly channel: string;
  readonly recipient: string;
  readonly subject: string | null;
  readonly body: string;
  readonly status: string;
  readonly template_id: string | null;
  readonly sequence_id: string | null;
  readonly sequence_step: number | string | null;
  readonly idempotency_key: string;
  readonly provider: string | null;
  readonly provider_message_id: string | null;
  readonly provider_template_name: string | null;
  readonly language: string;
  readonly provider_parameters: unknown;
  readonly attempts: number | string;
  readonly max_attempts: number | string;
  readonly scheduled_for: Date | string;
  readonly next_attempt_at: Date | string | null;
  readonly locked_until: Date | string | null;
  readonly failure_code: string | null;
  readonly failure_reason: string | null;
  readonly sent_at: Date | string | null;
  readonly delivered_at: Date | string | null;
  readonly failed_at: Date | string | null;
  readonly replied_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function toChannel(value: unknown): Channel {
  const channel = toText(value, 'channel', CORRUPT);
  if (channel !== 'email' && channel !== 'sms' && channel !== 'whatsapp') {
    throw messageDataCorrupt('channel');
  }
  return channel;
}

function toStatus(value: unknown): DeliveryState {
  const status = toText(value, 'status', CORRUPT);
  if (
    status !== 'queued' &&
    status !== 'sent' &&
    status !== 'delivered' &&
    status !== 'failed' &&
    status !== 'replied'
  ) {
    throw messageDataCorrupt('status');
  }
  return status;
}

export function mapMessageRow(row: OutboundMessageRow): OutboundMessage {
  return OutboundMessage.reconstitute({
    id: toText(row.id, 'id', CORRUPT),
    tenantId: toText(row.tenant_id, 'tenant_id', CORRUPT),
    leadId: toText(row.lead_id, 'lead_id', CORRUPT),
    channel: toChannel(row.channel),
    recipient: toText(row.recipient, 'recipient', CORRUPT),
    subject: toNullableText(row.subject, 'subject', CORRUPT),
    body: toText(row.body, 'body', CORRUPT),
    status: toStatus(row.status),
    templateId: toNullableText(row.template_id, 'template_id', CORRUPT),
    sequenceId: toNullableText(row.sequence_id, 'sequence_id', CORRUPT),
    sequenceStep:
      row.sequence_step === null ? null : toInteger(row.sequence_step, 'sequence_step', CORRUPT),
    campaignId: toNullableText(row.campaign_id, 'campaign_id', CORRUPT),
    idempotencyKey: toText(row.idempotency_key, 'idempotency_key', CORRUPT),
    provider: toNullableText(row.provider, 'provider', CORRUPT),
    providerMessageId: toNullableText(row.provider_message_id, 'provider_message_id', CORRUPT),
    providerTemplateName: toNullableText(
      row.provider_template_name,
      'provider_template_name',
      CORRUPT,
    ),
    language: toText(row.language, 'language', CORRUPT),
    providerParameters: toStringArray(row.provider_parameters, 'provider_parameters', CORRUPT),
    attempts: toInteger(row.attempts, 'attempts', CORRUPT),
    maxAttempts: toInteger(row.max_attempts, 'max_attempts', CORRUPT),
    scheduledFor: toDate(row.scheduled_for, 'scheduled_for', CORRUPT),
    nextAttemptAt: toNullableDate(row.next_attempt_at, 'next_attempt_at', CORRUPT),
    lockedUntil: toNullableDate(row.locked_until, 'locked_until', CORRUPT),
    failureCode: toNullableText(row.failure_code, 'failure_code', CORRUPT),
    failureReason: toNullableText(row.failure_reason, 'failure_reason', CORRUPT),
    sentAt: toNullableDate(row.sent_at, 'sent_at', CORRUPT),
    deliveredAt: toNullableDate(row.delivered_at, 'delivered_at', CORRUPT),
    failedAt: toNullableDate(row.failed_at, 'failed_at', CORRUPT),
    repliedAt: toNullableDate(row.replied_at, 'replied_at', CORRUPT),
    createdAt: toDate(row.created_at, 'created_at', CORRUPT),
    updatedAt: toDate(row.updated_at, 'updated_at', CORRUPT),
  });
}

async function insertOutbox(executor: DatabaseExecutor, outbox: OutboxEventRecord): Promise<void> {
  await executor.query(
    `INSERT INTO shared.outbox_events (tenant_id, event_type, payload, occurred_at)
     VALUES ($1, $2, $3::jsonb, $4)`,
    [outbox.tenantId, outbox.eventType, JSON.stringify(outbox.payload) ?? '{}', outbox.occurredAt],
  );
}

/**
 * PostgreSQL adapter for outbound messages.
 *
 * Claiming is a single `UPDATE ... FROM ... FOR UPDATE SKIP LOCKED` statement, so
 * two workers can never lease the same row. Every later write is guarded by
 * `(status, attempts)`, which detects a competing webhook or worker without a
 * separate version column.
 */
export class PostgresOutboundMessageRepository implements OutboundMessageRepository {
  constructor(private readonly database: Database) {}

  async findById(tenantId: string, messageId: string): Promise<OutboundMessage | undefined> {
    const result = await this.database.query<OutboundMessageRow>(
      `SELECT ${MESSAGE_COLUMNS}
       FROM outreach.messages
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, messageId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async findByIdempotencyKey(tenantId: string, key: string): Promise<OutboundMessage | undefined> {
    const result = await this.database.query<OutboundMessageRow>(
      `SELECT ${MESSAGE_COLUMNS}
       FROM outreach.messages
       WHERE tenant_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [tenantId, key],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async list(tenantId: string, options: MessageListOptions): Promise<readonly OutboundMessage[]> {
    const conditions = ['tenant_id = $1', 'lead_id IS NOT NULL'];
    const parameters: unknown[] = [tenantId];

    if (options.status !== undefined) {
      parameters.push(options.status);
      conditions.push(`status = $${parameters.length}`);
    }
    if (options.leadId !== undefined) {
      parameters.push(options.leadId);
      conditions.push(`lead_id = $${parameters.length}`);
    }
    if (options.sequenceId !== undefined) {
      parameters.push(options.sequenceId);
      conditions.push(`sequence_id = $${parameters.length}`);
    }
    parameters.push(options.limit);

    const result = await this.database.query<OutboundMessageRow>(
      `SELECT ${MESSAGE_COLUMNS}
       FROM outreach.messages
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT $${parameters.length}`,
      parameters,
    );

    return result.rows.map(mapMessageRow);
  }

  async insert(message: OutboundMessage, outbox: OutboxEventRecord): Promise<MessageInsertOutcome> {
    const snapshot = message.toSnapshot();

    return this.database.transaction(async (transaction) => {
      const inserted = await transaction.query<OutboundMessageRow>(
        `INSERT INTO outreach.messages (
           id, tenant_id, lead_id, channel, recipient, subject, body, status, template_id,
           sequence_id, sequence_step, idempotency_key, provider_template_name, language,
           provider_parameters, attempts, max_attempts, scheduled_for, created_at, updated_at
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
           $18, $19, $20
         )
         ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
         RETURNING ${MESSAGE_COLUMNS}`,
        [
          snapshot.id,
          snapshot.tenantId,
          snapshot.leadId,
          snapshot.channel,
          snapshot.recipient,
          snapshot.subject,
          snapshot.body,
          snapshot.status,
          snapshot.templateId,
          snapshot.sequenceId,
          snapshot.sequenceStep,
          snapshot.idempotencyKey,
          snapshot.providerTemplateName,
          snapshot.language,
          [...snapshot.providerParameters],
          snapshot.attempts,
          snapshot.maxAttempts,
          snapshot.scheduledFor,
          snapshot.createdAt,
          snapshot.updatedAt,
        ],
      );

      const row = inserted.rows[0];
      if (row !== undefined) {
        await insertOutbox(transaction, outbox);
        return { status: 'created', message: mapMessageRow(row) };
      }

      const existing = await transaction.query<OutboundMessageRow>(
        `SELECT ${MESSAGE_COLUMNS}
         FROM outreach.messages
         WHERE tenant_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [snapshot.tenantId, snapshot.idempotencyKey],
      );
      const existingRow = existing.rows[0];
      if (existingRow === undefined) {
        throw messageDataCorrupt('idempotency_key');
      }

      return { status: 'duplicate', message: mapMessageRow(existingRow) };
    });
  }

  async claimDue(options: ClaimDueOptions): Promise<readonly OutboundMessage[]> {
    const parameters: unknown[] = [options.now, options.limit, options.leaseMs];
    let tenantFilter = '';
    if (options.tenantId !== undefined) {
      parameters.push(options.tenantId);
      tenantFilter = ` AND tenant_id = $${parameters.length}`;
    }

    const result = await this.database.query<OutboundMessageRow>(
      `WITH due AS (
         SELECT id
         FROM outreach.messages
         WHERE status = 'queued'
           AND lead_id IS NOT NULL
           AND scheduled_for <= $1
           AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
           AND (locked_until IS NULL OR locked_until < $1)
           AND attempts < max_attempts${tenantFilter}
         ORDER BY scheduled_for ASC, created_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE outreach.messages m
       SET attempts = m.attempts + 1,
           locked_until = $1::timestamptz + ($3::int * interval '1 millisecond'),
           updated_at = $1
       FROM due
       WHERE m.id = due.id
       RETURNING ${MESSAGE_COLUMNS_ALIASED}`,
      parameters,
    );

    return result.rows.map(mapMessageRow);
  }

  async claimById(
    tenantId: string,
    messageId: string,
    leaseMs: number,
    now: Date,
  ): Promise<OutboundMessage | undefined> {
    const result = await this.database.query<OutboundMessageRow>(
      `UPDATE outreach.messages
       SET attempts = attempts + 1,
           locked_until = $3::timestamptz + ($4::int * interval '1 millisecond'),
           updated_at = $3
       WHERE id = $1
         AND tenant_id = $2
         AND status = 'queued'
         AND lead_id IS NOT NULL
         AND scheduled_for <= $3
         AND (next_attempt_at IS NULL OR next_attempt_at <= $3)
         AND (locked_until IS NULL OR locked_until < $3)
         AND attempts < max_attempts
       RETURNING ${MESSAGE_COLUMNS}`,
      [messageId, tenantId, now, leaseMs],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async save(mutation: MessageMutation): Promise<OutboundMessage | undefined> {
    const before = mutation.previous.toSnapshot();
    const after = mutation.next.toSnapshot();

    return this.database.transaction(async (transaction) => {
      const result = await transaction.query<OutboundMessageRow>(
        `UPDATE outreach.messages
         SET status = $5,
             recipient = $6,
             subject = $7,
             body = $8,
             provider = $9,
             provider_message_id = $10,
             attempts = $11,
             scheduled_for = $12,
             next_attempt_at = $13,
             locked_until = $14,
             failure_code = $15,
             failure_reason = $16,
             sent_at = $17,
             delivered_at = $18,
             failed_at = $19,
             replied_at = $20,
             updated_at = $21
         WHERE id = $1
           AND tenant_id = $2
           AND status = $3
           AND attempts = $4
         RETURNING ${MESSAGE_COLUMNS}`,
        [
          after.id,
          after.tenantId,
          before.status,
          before.attempts,
          after.status,
          after.recipient,
          after.subject,
          after.body,
          after.provider,
          after.providerMessageId,
          after.attempts,
          after.scheduledFor,
          after.nextAttemptAt,
          after.lockedUntil,
          after.failureCode,
          after.failureReason,
          after.sentAt,
          after.deliveredAt,
          after.failedAt,
          after.repliedAt,
          after.updatedAt,
        ],
      );

      const row = result.rows[0];
      if (row === undefined) {
        return undefined;
      }
      if (mutation.outbox !== undefined) {
        await insertOutbox(transaction, mutation.outbox);
      }

      return mapMessageRow(row);
    });
  }

  async defer(input: {
    readonly message: OutboundMessage;
    readonly retryAt: Date;
    readonly reasonCode: string;
    readonly reason: string;
    readonly now: Date;
    readonly outbox?: OutboxEventRecord;
  }): Promise<OutboundMessage | undefined> {
    const message = input.message.toSnapshot();

    return this.database.transaction(async (transaction) => {
      const result = await transaction.query<OutboundMessageRow>(
        `UPDATE outreach.messages
         SET attempts = GREATEST(attempts - 1, 0),
             locked_until = NULL,
             next_attempt_at = $5,
             failure_code = $6,
             failure_reason = $7,
             updated_at = $8
         WHERE id = $1
           AND tenant_id = $2
           AND status = $3
           AND attempts = $4
         RETURNING ${MESSAGE_COLUMNS}`,
        [
          message.id,
          message.tenantId,
          message.status,
          message.attempts,
          input.retryAt,
          input.reasonCode,
          input.reason,
          input.now,
        ],
      );

      const row = result.rows[0];
      if (row === undefined) {
        return undefined;
      }
      if (input.outbox !== undefined) {
        await insertOutbox(transaction, input.outbox);
      }

      return mapMessageRow(row);
    });
  }

  async findByProviderMessageId(
    provider: string,
    providerMessageId: string,
  ): Promise<OutboundMessage | undefined> {
    const result = await this.database.query<OutboundMessageRow>(
      `SELECT ${MESSAGE_COLUMNS}
       FROM outreach.messages
       WHERE provider = $1 AND provider_message_id = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [provider, providerMessageId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async findLatestByRecipient(
    channel: string,
    recipient: string,
  ): Promise<OutboundMessage | undefined> {
    const result = await this.database.query<OutboundMessageRow>(
      `SELECT ${MESSAGE_COLUMNS}
       FROM outreach.messages
       WHERE channel = $1 AND recipient = $2 AND lead_id IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 1`,
      [channel, recipient],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapMessageRow(row);
  }

  async countSentSince(
    tenantId: string,
    options: { readonly since: Date; readonly sequenceId?: string },
  ): Promise<number> {
    const parameters: unknown[] = [tenantId, options.since];
    let sequenceFilter = '';
    if (options.sequenceId !== undefined) {
      parameters.push(options.sequenceId);
      sequenceFilter = ` AND sequence_id = $${parameters.length}`;
    }

    const result = await this.database.query<{ readonly count: number | string }>(
      `SELECT count(*)::int AS count
       FROM outreach.messages
       WHERE tenant_id = $1
         AND sent_at >= $2
         AND status IN ('sent', 'delivered', 'replied')${sequenceFilter}`,
      parameters,
    );

    const row = result.rows[0];
    if (row === undefined) {
      throw messageDataCorrupt('count');
    }
    return toInteger(row.count, 'count', CORRUPT);
  }

  async cancelQueuedForLead(input: {
    readonly tenantId: string;
    readonly leadId: string;
    readonly reasonCode: string;
    readonly now: Date;
  }): Promise<number> {
    return this.database.transaction(async (transaction) => {
      const updated = await transaction.query<OutboundMessageRow>(
        `UPDATE outreach.messages
         SET status = 'failed',
             failure_code = $3,
             failure_reason = $4,
             failed_at = $5,
             locked_until = NULL,
             next_attempt_at = NULL,
             updated_at = $5
         WHERE tenant_id = $1 AND lead_id = $2 AND status = 'queued'
         RETURNING ${MESSAGE_COLUMNS}`,
        [
          input.tenantId,
          input.leadId,
          input.reasonCode,
          'The homeowner replied before this message was sent',
          input.now,
        ],
      );

      for (const row of updated.rows) {
        await insertOutbox(transaction, messageFailedOutbox(mapMessageRow(row), input.now));
      }

      return updated.rows.length;
    });
  }
}
