import type { Logger } from '../../../shared/index.js';
import { retryDelayMs, type RetryPolicy } from '../domain/sequence-rules.js';
import { INBOUND_EVENT_TYPES, LeadScoredEventPayloadSchema } from './outreach-events.js';
import type {
  ClaimedIntegrationEvent,
  EventOutcome,
  IntegrationEventRepository,
} from './ports/integration-event-repository.js';
import type { EnrollLeadHandler } from './commands/enroll-lead.handler.js';

export interface LeadScoredConsumerDependencies {
  readonly events: IntegrationEventRepository;
  readonly enrollLead: EnrollLeadHandler;
  readonly logger: Logger;
  readonly consumerName: string;
  readonly batchSize: number;
  readonly maxAttempts: number;
  readonly retryPolicy: RetryPolicy;
  readonly now?: () => Date;
}

export interface ConsumerRunSummary {
  readonly claimed: number;
  readonly processed: number;
  readonly ignored: number;
  readonly invalid: number;
  readonly failed: number;
}

/**
 * Consumes `ai-engine.lead.scored` from the shared outbox.
 *
 * The event is validated against the inbound contract before any work happens.
 * A malformed or lead-less event is completed (not retried) because replaying it
 * can never succeed; a transient failure is retried with exponential backoff and
 * bounded attempts.
 */
export class LeadScoredEventConsumer {
  private readonly dependencies: LeadScoredConsumerDependencies;
  private readonly now: () => Date;

  constructor(dependencies: LeadScoredConsumerDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => new Date());
  }

  async consumeOnce(): Promise<ConsumerRunSummary> {
    const now = this.now();
    const claimed = await this.dependencies.events.claimPending({
      consumer: this.dependencies.consumerName,
      eventTypes: INBOUND_EVENT_TYPES,
      limit: this.dependencies.batchSize,
      maxAttempts: this.dependencies.maxAttempts,
      now,
    });

    const counts: Record<Exclude<keyof ConsumerRunSummary, 'claimed'>, number> = {
      processed: 0,
      ignored: 0,
      invalid: 0,
      failed: 0,
    };

    for (const item of claimed) {
      const outcome = await this.processSafely(item);
      counts[outcome] += 1;
    }

    const summary: ConsumerRunSummary = { claimed: claimed.length, ...counts };

    if (summary.claimed > 0) {
      this.dependencies.logger.info({ ...summary }, 'outreach lead-scored consumer run');
    }
    return summary;
  }

  private async processSafely(
    item: ClaimedIntegrationEvent,
  ): Promise<'processed' | 'ignored' | 'invalid' | 'failed'> {
    const { event } = item;
    const now = this.now();

    const payload = LeadScoredEventPayloadSchema.safeParse(event.payload);
    if (!payload.success) {
      await this.complete(event.id, 'invalid', now);
      this.dependencies.logger.warn(
        {
          eventId: event.id,
          issues: payload.error.issues.map((issue) => issue.path.join('.')),
        },
        'outreach ignored a malformed lead-scored event',
      );
      return 'invalid';
    }

    if (event.tenantId !== null && event.tenantId !== payload.data.tenantId) {
      await this.complete(event.id, 'invalid', now);
      this.dependencies.logger.error(
        { eventId: event.id, tenantId: event.tenantId },
        'outreach rejected a lead-scored event whose tenant does not match its envelope',
      );
      return 'invalid';
    }

    if (payload.data.leadId === null) {
      await this.complete(event.id, 'ignored', now);
      return 'ignored';
    }

    try {
      const result = await this.dependencies.enrollLead.handle(payload.data.tenantId, {
        leadId: payload.data.leadId,
        evaluationId: payload.data.evaluationId,
        score: payload.data.score,
        warmth: payload.data.warmth,
        qualification: payload.data.qualification,
        propertyType: payload.data.propertyType,
        timeline: payload.data.timeline,
        budgetBand: payload.data.budgetBand,
        triggeredAt: new Date(payload.data.evaluatedAt),
      });

      await this.complete(
        event.id,
        result.outcome === 'enrolled' || result.outcome === 'duplicate' ? 'processed' : 'ignored',
        now,
      );
      return result.outcome === 'skipped' ? 'ignored' : 'processed';
    } catch (error) {
      const retryAt = new Date(
        now.getTime() + retryDelayMs(item.attempts, this.dependencies.retryPolicy),
      );
      await this.dependencies.events.fail({
        consumer: this.dependencies.consumerName,
        eventId: event.id,
        error: error instanceof Error ? error.message.slice(0, 500) : 'Unknown consumption error',
        retryAt,
        now,
      });
      this.dependencies.logger.error(
        { err: error, eventId: event.id, attempts: item.attempts },
        'outreach failed to consume a lead-scored event; scheduled a retry',
      );
      return 'failed';
    }
  }

  private async complete(eventId: string, outcome: EventOutcome, now: Date): Promise<void> {
    await this.dependencies.events.complete({
      consumer: this.dependencies.consumerName,
      eventId,
      outcome,
      now,
    });
  }
}
