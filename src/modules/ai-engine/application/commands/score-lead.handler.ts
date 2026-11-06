import { createHash, randomUUID } from 'node:crypto';
import type { Logger } from '../../../../shared/index.js';
import { LeadAssessment, isValidIdempotencyKey } from '../../domain/lead-assessment.js';
import {
  idempotencyKeyReused,
  invalidIdempotencyKey,
  invalidScoringInput,
  leadArchived,
  leadNotFound,
} from '../../domain/errors.js';
import { isUuid } from '../../domain/identifiers.js';
import {
  MAX_BUDGET_CENTS,
  normalizePropertyType,
  normalizeTimeline,
  type PropertyType,
  type Timeline,
} from '../../domain/scoring.js';
import { ScoringConfiguration } from '../../domain/scoring-configuration.js';
import { AI_ENGINE_EVENT_TYPES, type LeadScoredEventPayload } from '../ai-engine-events.js';
import type { LeadDirectory, LeadDirectoryEntry } from '../ports/lead-directory.js';
import type { LeadScoringRepository, OutboxEventRecord } from '../ports/lead-scoring-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toLeadAssessmentView, type ScoreLeadResult } from '../views.js';

export interface ScoreLeadCommand {
  readonly leadId?: string | null;
  readonly propertyType?: string | null;
  readonly timeline: string;
  readonly budgetCents?: number | null;
  readonly idempotencyKey?: string | null;
}

interface RequestFingerprint {
  readonly leadId: string | null;
  readonly propertyType: PropertyType;
  readonly timeline: Timeline;
  readonly budgetCents: number | null;
}

/**
 * Scores one lead.
 *
 * The lead id is optional: an operator may grade an enquiry that has not yet
 * been written to discovery, but when an id is supplied the lead is resolved
 * through discovery's public facade and its lifecycle is enforced. An
 * idempotency key turns client retries into reads of the original evaluation.
 */
export class ScoreLeadHandler {
  constructor(
    private readonly repository: LeadScoringRepository,
    private readonly leadDirectory: LeadDirectory,
    private readonly tenantGuard: TenantGuard,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(tenantId: string, command: ScoreLeadCommand): Promise<ScoreLeadResult> {
    await this.tenantGuard.requireActiveTenant(tenantId);

    const requestedLeadId = command.leadId ?? null;
    if (requestedLeadId !== null && !isUuid(requestedLeadId)) {
      throw invalidScoringInput('leadId', 'leadId must be a UUID');
    }

    const lead =
      requestedLeadId === null
        ? undefined
        : await this.leadDirectory.findLead(tenantId, requestedLeadId);
    if (requestedLeadId !== null && lead === undefined) {
      throw leadNotFound();
    }

    const propertyType = this.resolvePropertyType(command.propertyType, lead);
    const timeline = this.resolveTimeline(command.timeline);
    const budgetCents = this.resolveBudget(command.budgetCents);
    const idempotencyKey = this.resolveIdempotencyKey(command.idempotencyKey);

    const fingerprint: RequestFingerprint = {
      leadId: lead?.leadId ?? null,
      propertyType,
      timeline,
      budgetCents,
    };
    const requestHash = createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');

    if (idempotencyKey !== null) {
      const existing = await this.repository.findEvaluationByIdempotencyKey(
        tenantId,
        idempotencyKey,
      );
      if (existing !== undefined) {
        if (existing.requestHash !== requestHash) {
          throw idempotencyKeyReused();
        }
        return {
          assessment: toLeadAssessmentView(existing),
          idempotentReplay: true,
        };
      }
    }

    // Replay wins over current lifecycle state: a retry of an already-accepted
    // request must return the original decision even if the lead was archived
    // afterwards. Only a genuinely new assessment is blocked.
    if (lead?.status === 'archived') {
      throw leadArchived();
    }

    const configuration =
      (await this.repository.findConfiguration(tenantId)) ??
      ScoringConfiguration.defaults(tenantId);

    const assessment = LeadAssessment.evaluate({
      id: randomUUID(),
      tenantId,
      leadId: fingerprint.leadId,
      propertyType,
      timeline,
      budgetCents,
      rules: configuration.rules,
      configurationVersion: configuration.version,
      requestHash,
      idempotencyKey,
      now: this.now(),
    });

    const payload: LeadScoredEventPayload = {
      evaluationId: assessment.id,
      tenantId,
      leadId: assessment.leadId,
      score: assessment.score,
      confidence: assessment.confidence,
      warmth: assessment.warmth,
      qualification: assessment.qualification,
      propertyType: assessment.propertyType,
      timeline: assessment.timeline,
      budgetBand: assessment.budgetBand,
      configurationVersion: assessment.configurationVersion,
      evaluatedAt: assessment.evaluatedAt.toISOString(),
    };
    const outbox: OutboxEventRecord = {
      tenantId,
      eventType: AI_ENGINE_EVENT_TYPES.leadScored,
      payload,
      occurredAt: assessment.evaluatedAt,
    };

    const outcome = await this.repository.saveEvaluation(assessment, outbox);
    if (outcome.status === 'duplicate') {
      if (outcome.assessment.requestHash !== requestHash) {
        throw idempotencyKeyReused();
      }
      return {
        assessment: toLeadAssessmentView(outcome.assessment),
        idempotentReplay: true,
      };
    }

    this.logger.info(
      {
        tenantId,
        evaluationId: assessment.id,
        leadId: assessment.leadId,
        score: assessment.score,
        warmth: assessment.warmth,
        qualification: assessment.qualification,
      },
      'lead assessment recorded',
    );

    return {
      assessment: toLeadAssessmentView(outcome.assessment),
      idempotentReplay: false,
    };
  }

  private resolvePropertyType(
    requested: string | null | undefined,
    lead: LeadDirectoryEntry | undefined,
  ): PropertyType {
    if (requested !== null && requested !== undefined) {
      const normalized = normalizePropertyType(requested);
      if (normalized === undefined) {
        throw invalidScoringInput(
          'propertyType',
          'propertyType is not a recognised loft-conversion property type',
        );
      }
      return normalized;
    }

    const fromLead = normalizePropertyType(lead?.propertyType ?? null);
    if (fromLead === undefined) {
      throw invalidScoringInput(
        'propertyType',
        'propertyType is required when the lead has no usable property type',
      );
    }
    return fromLead;
  }

  private resolveTimeline(value: string): Timeline {
    const timeline = normalizeTimeline(value);
    if (timeline === undefined) {
      throw invalidScoringInput('timeline', 'timeline is not a supported value');
    }
    return timeline;
  }

  private resolveBudget(value: number | null | undefined): number | null {
    if (value === null || value === undefined) {
      return null;
    }
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_BUDGET_CENTS) {
      throw invalidScoringInput(
        'budgetCents',
        `budgetCents must be an integer between 0 and ${MAX_BUDGET_CENTS}`,
      );
    }
    return value;
  }

  private resolveIdempotencyKey(value: string | null | undefined): string | null {
    if (value === null || value === undefined) {
      return null;
    }

    const key = value.trim();
    if (!isValidIdempotencyKey(key)) {
      throw invalidIdempotencyKey();
    }
    return key;
  }
}
