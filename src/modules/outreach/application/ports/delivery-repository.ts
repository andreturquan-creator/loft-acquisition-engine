import type { OutboundMessage } from '../../domain/outbound-message.js';
import type { OutboxEventRecord } from './outbox.js';
import type { Suppression } from '../../domain/suppression.js';

export interface ProviderEventClaim {
  readonly provider: string;
  readonly eventId: string;
  readonly occurredAt: Date;
  /** Small, PII-free summary for the audit trail. */
  readonly payload: Readonly<Record<string, unknown>>;
}

/**
 * Provider webhook ledger and suppression list.
 *
 * `claimProviderEvent` is an insert-and-detect: `true` means this delivery owns
 * the event, `false` means it is a provider retry that must be acknowledged but
 * not processed twice.
 */
export interface DeliveryRepository {
  claimProviderEvent(claim: ProviderEventClaim): Promise<boolean>;
  findByProviderMessageId(
    provider: string,
    providerMessageId: string,
  ): Promise<OutboundMessage | undefined>;
  findLatestByRecipient(channel: string, recipient: string): Promise<OutboundMessage | undefined>;
  /**
   * Records the suppression and its integration event atomically. Returns
   * `false` when the address was already suppressed.
   */
  addSuppression(suppression: Suppression, outbox: OutboxEventRecord): Promise<boolean>;
  isSuppressed(tenantId: string, channel: string, recipient: string): Promise<boolean>;
}
