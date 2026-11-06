import type {
  BudgetBand,
  LeadWarmth,
  PropertyType,
  Qualification,
  Timeline,
} from '../domain/scoring.js';

/**
 * Integration events published through the shared outbox.
 *
 * Other contexts (notably outreach) consume these facts asynchronously. The
 * payloads are intentionally PII-free and carry only scoring decisions plus the
 * logical lead/evaluation identifiers.
 */
export const AI_ENGINE_EVENT_TYPES = {
  leadScored: 'ai-engine.lead.scored',
  scoringConfigurationUpdated: 'ai-engine.scoring_configuration.updated',
} as const;

export type AiEngineEventType = (typeof AI_ENGINE_EVENT_TYPES)[keyof typeof AI_ENGINE_EVENT_TYPES];

export interface LeadScoredEventPayload {
  readonly [key: string]: unknown;
  readonly evaluationId: string;
  readonly tenantId: string;
  readonly leadId: string | null;
  readonly score: number;
  readonly confidence: number;
  readonly warmth: LeadWarmth;
  readonly qualification: Qualification;
  readonly propertyType: PropertyType;
  readonly timeline: Timeline;
  readonly budgetBand: BudgetBand;
  readonly configurationVersion: number;
  readonly evaluatedAt: string;
}

export interface ScoringConfigurationUpdatedEventPayload {
  readonly [key: string]: unknown;
  readonly tenantId: string;
  readonly version: number;
  readonly weights: {
    readonly propertyType: number;
    readonly timeline: number;
    readonly budget: number;
  };
  readonly warmthThresholds: {
    readonly hot: number;
    readonly warm: number;
    readonly cool: number;
  };
  readonly qualificationThresholds: {
    readonly qualified: number;
    readonly nurture: number;
  };
  readonly updatedAt: string;
}
