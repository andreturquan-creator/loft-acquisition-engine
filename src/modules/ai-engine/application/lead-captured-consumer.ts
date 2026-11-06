import { z } from 'zod';
import { isAppError, type Logger } from '../../../shared/index.js';
import { normalizeTimeline } from '../domain/scoring.js';
import type { LeadScoringService } from './lead-scoring-service.js';
import type {
  ClaimedInboundEvent,
  InboundEventOutcome,
  InboundEventRepository,
} from './ports/inbound-event-repository.js';

/**
 * The ai-engine subscribes to discovery's public capture fact. It deliberately
 * re-declares the event name and validates the payload locally instead of
 * importing the discovery module, keeping the two contexts deployable and
 * versionable independently.
 */
export const AI_ENGINE_INBOUND_EVENT_TYPES = ['discovery.lead.captured'] as const;

const DISCOVERY_LEAD_CAPTURED = AI_ENGINE_INBOUND_EVENT_TYPES[0];

const LeadCapturedPayloadSchema = z
  .object({
    leadId: z.string().uuid(),
    tenantId: z.string().uuid(),
    propertyType: z.string().trim().min(1).max(80).nullish(),
    timeline: z.string().trim().min(1).max(40).nullish(),
    budgetCents: z.number().int().min(0).nullish(),
    capturedAt: z.string().min(1),
  })
  .passthrough();

export interface ConsumerRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export interface LeadCapturedConsumerDependencies {
  readonly events: InboundEventRepository;
  readonly scoring: LeadScoringService;
  readonly logger: Logger;
  readonly consumerName: string;
  readonly batchSize: number;
  readonly retryPolicy: ConsumerRetryPolicy;
  readonly now?: () => Date;
}

export interface LeadCapturedConsumerSummary {
  readonly claimed: number;
  readonly processed: number;
  readonly ignored: number;
  readonly invalid: number;
  readonly failed: number;
}

function retryDelayMs(attempt: number, policy: ConsumerRetryPolicy): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 10));
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
}

/**
 * Consumes `discovery.lead.captured` from the shared outbox and scores the lead.
 *
 * Scoring is idempotent by construction: the consumer derives a stable
 * idempotency key from the lead id, so a replayed or redelivered event returns
 * the original evaluation instead of appending a second scoring fact. A
 * malformed payload or a lead that can never be scored is completed rather than
 * retried; only transient failures consume the retry budget.
 */
export class LeadCapturedEventConsumer {
  private readonly dependencies: LeadCapturedConsumerDependencies;
  private readonly now: () => Date;

  constructor(dependencies: LeadCapturedConsumerDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => new Date());
  }

  async consumeOnce(): Promise<LeadCapturedConsumerSummary> {
    const now = this.now();
    const claimed = await this.dependencies.events.claimPending({
      consumer: this.dependencies.consumerName,
      eventTypes: [DISCOVERY_LEAD_CAPTURED],
      limit: this.dependencies.batchSize,
      maxAttempts: this.dependencies.retryPolicy.maxAttempts,
      now,
    });

    const counts: Record<Exclude<keyof LeadCapturedConsumerSummary, 'claimed'>, number> = {
      processed: 0,
      ignored: 0,
      invalid: 0,
      failed: 0,
    };

    for (const item of claimed) {
      const outcome = await this.processSafely(item);
      counts[outcome] += 1;
    }

    const summary: LeadCapturedConsumerSummary = { claimed: claimed.length, ...counts };
    if (summary.claimed > 0) {
      this.dependencies.logger.info({ ...summary }, 'ai-engine lead-captured consumer run');
    }
    return summary;
  }

  private async processSafely(
    item: ClaimedInboundEvent,
  ): Promise<'processed' | 'ignored' | 'invalid' | 'failed'> {
    const now = this.now();
    const { event } = item;

    const payload = LeadCapturedPayloadSchema.safeParse(event.payload);
    if (!payload.success) {
      await this.complete(event.id, 'invalid', now);
      this.dependencies.logger.warn(
        { eventId: event.id, issues: payload.error.issues.map((issue) => issue.path.join('.')) },
        'ai-engine ignored a malformed discovery lead-captured event',
      );
      return 'invalid';
    }

    if (event.tenantId !== null && event.tenantId !== payload.data.tenantId) {
      await this.complete(event.id, 'invalid', now);
      this.dependencies.logger.error(
        { eventId: event.id, tenantId: event.tenantId },
        'ai-engine rejected a lead-captured event whose tenant does not match its envelope',
      );
      return 'invalid';
    }

    try {
      // Lead forms are free text. A value outside the rubric vocabulary becomes
      // `unknown` (which lowers confidence) instead of a permanently invalid
      // event; unknown is already a first-class rubric input.
      const timeline = normalizeTimeline(payload.data.timeline ?? null) ?? 'unknown';

      await this.dependencies.scoring.scoreLead(payload.data.tenantId, {
        leadId: payload.data.leadId,
        timeline,
        ...(payload.data.budgetCents === null || payload.data.budgetCents === undefined
          ? {}
          : { budgetCents: payload.data.budgetCents }),
        ...(payload.data.propertyType === null || payload.data.propertyType === undefined
          ? {}
          : { propertyType: payload.data.propertyType }),
        idempotencyKey: `discovery:lead:${payload.data.leadId}`,
      });
      await this.complete(event.id, 'processed', now);
      return 'processed';
    } catch (error) {
      if (isAppError(error) && (error.statusCode === 404 || error.statusCode === 409)) {
        await this.complete(event.id, 'ignored', now);
        this.dependencies.logger.warn(
          { eventId: event.id, leadId: payload.data.leadId, code: error.code },
          'ai-engine skipped a lead that can no longer be scored',
        );
        return 'ignored';
      }

      if (isAppError(error) && error.statusCode === 400) {
        await this.complete(event.id, 'invalid', now);
        this.dependencies.logger.warn(
          { eventId: event.id, leadId: payload.data.leadId, code: error.code },
          'ai-engine rejected a lead-captured event with invalid scoring input',
        );
        return 'invalid';
      }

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
        'ai-engine failed to score a captured lead; scheduled a retry',
      );
      return 'failed';
    }
  }

  private async complete(eventId: string, outcome: InboundEventOutcome, now: Date): Promise<void> {
    await this.dependencies.events.complete({
      consumer: this.dependencies.consumerName,
      eventId,
      outcome,
      now,
    });
  }
}
