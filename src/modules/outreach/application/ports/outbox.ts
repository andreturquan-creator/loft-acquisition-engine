/**
 * Durable integration event written to `shared.outbox_events` in the same
 * transaction as the outreach change it describes.
 *
 * The module owns the atomic write; a platform relay owns publication. A
 * message is therefore never marked sent without a corresponding event (and
 * vice versa).
 */
export interface OutboxEventRecord {
  readonly tenantId: string;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}
