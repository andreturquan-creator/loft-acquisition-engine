/** An inbound integration event read from `shared.outbox_events`. */
export interface InboundEventRecord {
  readonly id: string;
  readonly tenantId: string | null;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}

export interface ClaimedIntegrationEvent {
  readonly event: InboundEventRecord;
  /** 1 on the first delivery, incremented on each claimed retry. */
  readonly attempts: number;
}

export type EventOutcome = 'processed' | 'ignored' | 'invalid';

/**
 * Consumer-side receipt ledger.
 *
 * Outreach never mutates `shared.outbox_events.published_at` because other
 * consumers may still need the event; instead it records its own receipt and
 * retries only rows it owns.
 */
export interface IntegrationEventRepository {
  claimPending(input: {
    readonly consumer: string;
    readonly eventTypes: readonly string[];
    readonly limit: number;
    readonly maxAttempts: number;
    readonly now: Date;
  }): Promise<readonly ClaimedIntegrationEvent[]>;
  complete(input: {
    readonly consumer: string;
    readonly eventId: string;
    readonly outcome: EventOutcome;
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
