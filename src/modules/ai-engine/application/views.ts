import type { LeadAssessment } from '../domain/lead-assessment.js';
import type { ScoringConfiguration } from '../domain/scoring-configuration.js';
import {
  LEAD_WARMTH_LEVELS,
  PROPERTY_TYPES,
  QUALIFICATIONS,
  TIMELINES,
  type BudgetBand,
  type LeadWarmth,
  type PropertyType,
  type Qualification,
  type Timeline,
} from '../domain/scoring.js';
import type { AnalyticsCount, LeadAnalyticsSnapshot } from './ports/lead-scoring-repository.js';

export interface ScoreComponentView {
  readonly weight: number;
  readonly rating: number;
  readonly points: number;
}

export interface ScoreBreakdownView {
  readonly propertyType: ScoreComponentView;
  readonly timeline: ScoreComponentView;
  readonly budget: ScoreComponentView;
}

/**
 * Application DTO. The domain aggregate never leaves the module; this view is
 * an explicit, serializable projection used by the HTTP adapter and tests.
 */
export interface LeadAssessmentView {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string | null;
  readonly propertyType: PropertyType;
  readonly timeline: Timeline;
  readonly budgetCents: number | null;
  readonly budgetBand: BudgetBand;
  readonly score: number;
  readonly confidence: number;
  readonly warmth: LeadWarmth;
  readonly qualification: Qualification;
  readonly breakdown: ScoreBreakdownView;
  readonly rationale: string;
  readonly rubricVersion: string;
  readonly configurationVersion: number;
  readonly idempotencyKey: string | null;
  readonly evaluatedAt: Date;
}

export interface ScoringConfigurationView {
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
  readonly updatedAt: Date | null;
}

export interface AnalyticsBucketView {
  readonly key: string;
  readonly count: number;
  readonly percentage: number;
  readonly averageScore: number;
}

export interface LeadAnalyticsSummary {
  readonly tenantId: string;
  readonly windowDays: number;
  readonly generatedAt: Date;
  readonly totalEvaluations: number;
  readonly scoredLeads: number;
  readonly averageScore: number;
  readonly warmth: readonly AnalyticsBucketView[];
  readonly qualification: readonly AnalyticsBucketView[];
  readonly propertyType: readonly AnalyticsBucketView[];
  readonly timeline: readonly AnalyticsBucketView[];
}

export interface ScoreLeadResult {
  readonly assessment: LeadAssessmentView;
  readonly idempotentReplay: boolean;
}

function roundToTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

export function toLeadAssessmentView(assessment: LeadAssessment): LeadAssessmentView {
  const breakdown = assessment.breakdown;

  return {
    id: assessment.id,
    tenantId: assessment.tenantId,
    leadId: assessment.leadId,
    propertyType: assessment.propertyType,
    timeline: assessment.timeline,
    budgetCents: assessment.budgetCents,
    budgetBand: assessment.budgetBand,
    score: assessment.score,
    confidence: assessment.confidence,
    warmth: assessment.warmth,
    qualification: assessment.qualification,
    breakdown: {
      propertyType: { ...breakdown.propertyType },
      timeline: { ...breakdown.timeline },
      budget: { ...breakdown.budget },
    },
    rationale: assessment.rationale,
    rubricVersion: assessment.rubricVersion,
    configurationVersion: assessment.configurationVersion,
    idempotencyKey: assessment.idempotencyKey,
    evaluatedAt: assessment.evaluatedAt,
  };
}

export function toScoringConfigurationView(
  configuration: ScoringConfiguration,
): ScoringConfigurationView {
  return {
    tenantId: configuration.tenantId,
    version: configuration.version,
    weights: { ...configuration.weights },
    warmthThresholds: { ...configuration.warmthThresholds },
    qualificationThresholds: { ...configuration.qualificationThresholds },
    updatedAt: configuration.updatedAt,
  };
}

function bucket(
  keys: readonly string[],
  counts: readonly AnalyticsCount[],
  total: number,
): readonly AnalyticsBucketView[] {
  const byKey = new Map(counts.map((count) => [count.key, count] as const));

  return keys.map((key) => {
    const count = byKey.get(key);
    const bucketCount = count?.count ?? 0;

    return {
      key,
      count: bucketCount,
      percentage: total === 0 ? 0 : roundToTwoDecimals((bucketCount / total) * 100),
      averageScore: roundToTwoDecimals(count?.averageScore ?? 0),
    };
  });
}

export function toLeadAnalyticsSummary(
  snapshot: LeadAnalyticsSnapshot,
  tenantId: string,
  windowDays: number,
  generatedAt: Date,
): LeadAnalyticsSummary {
  return {
    tenantId,
    windowDays,
    generatedAt,
    totalEvaluations: snapshot.totalEvaluations,
    scoredLeads: snapshot.scoredLeads,
    averageScore: roundToTwoDecimals(snapshot.averageScore),
    warmth: bucket(LEAD_WARMTH_LEVELS, snapshot.warmth, snapshot.totalEvaluations),
    qualification: bucket(QUALIFICATIONS, snapshot.qualification, snapshot.totalEvaluations),
    propertyType: bucket(PROPERTY_TYPES, snapshot.propertyType, snapshot.totalEvaluations),
    timeline: bucket(TIMELINES, snapshot.timeline, snapshot.totalEvaluations),
  };
}
