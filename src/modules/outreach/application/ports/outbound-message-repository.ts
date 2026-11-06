import type { DeliveryState, OutboundMessage } from '../../domain/outbound-message.js';
import type { OutboxEventRecord } from './outbox.js';

export interface MessageListOptions {
  readonly status?: DeliveryState;
  readonly leadId?: string;
  readonly sequenceId?: string;
  readonly limit: number;
}

export interface ClaimDueOptions {
  readonly tenantId?: string;
  readonly limit: number;
  readonly leaseMs: number;
  readonly now: Date;
}

export interface MessageInsertOutcome {
  readonly status: 'created' | 'duplicate';
  readonly message: OutboundMessage;
}

export interface MessageMutation {
  /** Snapshot used for the compare-and-set guard. */
  readonly previous: OutboundMessage;
  readonly next: OutboundMessage;
  readonly outbox?: OutboxEventRecord;
}

/**
 * Persistence port for outbound messages.
 *
 * Every state change is a compare-and-set on `(status, attempts)` so a webhook
 * racing a dispatcher cannot regress a delivery state. A `undefined` result
 * means the row moved underneath the caller and the change was dropped.
 */
export interface OutboundMessageRepository {
  findById(tenantId: string, messageId: string): Promise<OutboundMessage | undefined>;
  findByIdempotencyKey(tenantId: string, key: string): Promise<OutboundMessage | undefined>;
  list(tenantId: string, options: MessageListOptions): Promise<readonly OutboundMessage[]>;
  insert(message: OutboundMessage, outbox: OutboxEventRecord): Promise<MessageInsertOutcome>;

  /** Leases due messages, incrementing `attempts`; `locked_until` prevents double sends. */
  claimDue(options: ClaimDueOptions): Promise<readonly OutboundMessage[]>;
  claimById(
    tenantId: string,
    messageId: string,
    leaseMs: number,
    now: Date,
  ): Promise<OutboundMessage | undefined>;

  save(mutation: MessageMutation): Promise<OutboundMessage | undefined>;

  /**
   * Refunds the lease attempt and reschedules. Used when the send was *not*
   * attempted (quiet hours, daily cap, suspended tenant) so a policy wait never
   * consumes retry budget.
   */
  defer(input: {
    readonly message: OutboundMessage;
    readonly retryAt: Date;
    readonly reasonCode: string;
    readonly reason: string;
    readonly now: Date;
    readonly outbox?: OutboxEventRecord;
  }): Promise<OutboundMessage | undefined>;

  findByProviderMessageId(
    provider: string,
    providerMessageId: string,
  ): Promise<OutboundMessage | undefined>;
  /** Cross-tenant lookup used to attribute an inbound reply or opt-out. */
  findLatestByRecipient(channel: string, recipient: string): Promise<OutboundMessage | undefined>;

  countSentSince(
    tenantId: string,
    options: { readonly since: Date; readonly sequenceId?: string },
  ): Promise<number>;

  /**
   * Fails every still-queued message for a lead. Used when the homeowner
   * replies so a message deferred by quiet hours cannot arrive afterwards.
   */
  cancelQueuedForLead(input: {
    readonly tenantId: string;
    readonly leadId: string;
    readonly reasonCode: string;
    readonly now: Date;
  }): Promise<number>;
}
