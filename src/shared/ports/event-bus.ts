export interface DomainEvent<Type extends string = string, Payload = unknown> {
  readonly id: string;
  readonly type: Type;
  readonly occurredAt: Date;
  readonly tenantId?: string;
  readonly payload: Payload;
}

export type EventHandler<Event extends DomainEvent = DomainEvent> = (
  event: Event,
) => Promise<void> | void;

/**
 * Integration seam between bounded contexts. Modules publish language-level
 * facts; they never call each other directly.
 *
 * The in-process adapter is suitable for a single instance and for bootstrapping.
 * Before production workflows rely on events, replace it with a transactional
 * outbox so publication and business writes share one database transaction.
 */
export interface EventBus {
  publish(event: DomainEvent): Promise<void>;
  subscribe(eventType: string, handler: EventHandler): () => void;
}
