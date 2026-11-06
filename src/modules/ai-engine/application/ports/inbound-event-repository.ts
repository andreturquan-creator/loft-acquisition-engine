/** An inbound integration event read from `shared.outbox_events`. */
export interface InboundEventRecord {
  readonly id: string;
  readonly tenantId: string | null;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}

export interface ClaimedInboundEvent {
  readonly event: InboundEventRecord;
  /** 1 on the first delivery, incremented on each claimed retry. */
  readonly attempts: number;
}

export type InboundEventOutcome = 'processed' | 'ignored' | 'invalid';

/**
 * Consumer-side receipt ledger.
 *
 * The ai-engine never mutates `shared.outbox_events.published_at`: the relay
 * owns publication and outreach has its own receipts for the same rows. Each
 * consumer records only what it claimed so events can be retried or replayed
 * independently.
 */
export interface InboundEventRepository {
  claimPending(input: {
    readonly consumer: string;
    readonly eventTypes: readonly string[];
    readonly limit: number;
    readonly maxAttempts: number;
    readonly now: Date;
  }): Promise<readonly ClaimedInboundEvent[]>;
  complete(input: {
    readonly consumer: string;
    readonly eventId: string;
    readonly outcome: InboundEventOutcome;
    readonly now: Date;
  }): Promise<void>;
  fail(input: {
    readonly consumer: string;
    readonly eventId: string;
    readonly error: string;
    readonly retryAt: Date;
    readonly now: Date;
  }): Promise<void>;
}
