import type { DomainEvent, EventBus, EventHandler } from '../../shared/ports/event-bus.js';
import type { Logger } from '../../shared/ports/logger.js';

/**
 * Single-process adapter. It preserves module boundaries but not delivery
 * guarantees. See docs/architecture.md before using it for money or outreach
 * side effects.
 */
export class InMemoryEventBus implements EventBus {
  private readonly handlers = new Map<string, Set<EventHandler>>();

  constructor(private readonly logger: Logger) {}

  async publish(event: DomainEvent): Promise<void> {
    const handlers = [...(this.handlers.get(event.type) ?? [])];

    if (handlers.length === 0) {
      this.logger.debug(
        { eventId: event.id, eventType: event.type },
        'domain event published without subscribers',
      );
      return;
    }

    const results = await Promise.allSettled(
      handlers.map(async (handler) => {
        await handler(event);
      }),
    );

    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );

    if (failures.length > 0) {
      for (const failure of failures) {
        this.logger.error(
          { err: failure.reason, eventId: event.id, eventType: event.type },
          'domain event handler failed',
        );
      }

      throw new AggregateError(
        failures.map((failure) => failure.reason as unknown),
        `One or more handlers failed for event ${event.type}`,
      );
    }
  }

  subscribe(eventType: string, handler: EventHandler): () => void {
    const handlers = this.handlers.get(eventType) ?? new Set<EventHandler>();
    handlers.add(handler);
    this.handlers.set(eventType, handlers);

    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        this.handlers.delete(eventType);
      }
    };
  }
}
