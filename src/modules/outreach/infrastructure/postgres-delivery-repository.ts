import type { Database } from '../../../shared/index.js';
import type { OutboundMessage } from '../domain/outbound-message.js';
import { outreachDataCorrupt } from '../domain/errors.js';
import type { Suppression } from '../domain/suppression.js';
import type {
  DeliveryRepository,
  ProviderEventClaim,
} from '../application/ports/delivery-repository.js';
import type { OutboxEventRecord } from '../application/ports/outbox.js';
import {
  MESSAGE_COLUMNS,
  mapMessageRow,
  type OutboundMessageRow,
} from './postgres-outbound-message-repository.js';

/**
 * PostgreSQL adapter for provider webhooks and the suppression list.
 *
 * Webhook events are deduplicated by `(provider, provider_event_id)` in the
 * database, not in memory, so two application instances processing the same
 * provider retry cannot double-apply a delivery state.
 */
export class PostgresDeliveryRepository implements DeliveryRepository {
  constructor(private readonly database: Database) {}

  async claimProviderEvent(claim: ProviderEventClaim): Promise<boolean> {
    const result = await this.database.query<{ readonly id: string }>(
      `INSERT INTO outreach.provider_events (provider, provider_event_id, occurred_at, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING id`,
      [claim.provider, claim.eventId, claim.occurredAt, JSON.stringify(claim.payload)],
    );

    return result.rows.length > 0;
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

  async addSuppression(suppression: Suppression, outbox: OutboxEventRecord): Promise<boolean> {
    return this.database.transaction(async (transaction) => {
      const inserted = await transaction.query<{ readonly recipient: string }>(
        `INSERT INTO outreach.suppressions (tenant_id, channel, recipient, reason, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, channel, recipient) DO NOTHING
         RETURNING recipient`,
        [
          suppression.tenantId,
          suppression.channel,
          suppression.recipient,
          suppression.reason,
          suppression.createdAt,
        ],
      );

      if (inserted.rows.length === 0) {
        return false;
      }

      await transaction.query(
        `INSERT INTO shared.outbox_events (tenant_id, event_type, payload, occurred_at)
         VALUES ($1, $2, $3::jsonb, $4)`,
        [
          outbox.tenantId,
          outbox.eventType,
          JSON.stringify(outbox.payload) ?? '{}',
          outbox.occurredAt,
        ],
      );

      return true;
    });
  }

  async isSuppressed(tenantId: string, channel: string, recipient: string): Promise<boolean> {
    if (recipient.length === 0 || recipient.length > 320) {
      throw outreachDataCorrupt('suppression.recipient');
    }

    const result = await this.database.query<{ readonly recipient: string }>(
      `SELECT recipient
       FROM outreach.suppressions
       WHERE tenant_id = $1 AND channel = $2 AND recipient = $3
       LIMIT 1`,
      [tenantId, channel, recipient],
    );

    return result.rows.length > 0;
  }
}
