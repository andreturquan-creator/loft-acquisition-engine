import { assessmentDataCorrupt, invalidScoringInput } from './errors.js';
import { isUuid } from './identifiers.js';
import {
  MAX_BUDGET_CENTS,
  SCORING_RUBRIC_VERSION,
  buildRationale,
  budgetBandFor,
  computeScore,
  deriveQualification,
  deriveWarmth,
  isBudgetBand,
  isLeadWarmth,
  isPropertyType,
  isQualification,
  isTimeline,
  validateScoringRules,
  type BudgetBand,
  type LeadWarmth,
  type PropertyType,
  type Qualification,
  type ScoreBreakdown,
  type ScoreComponent,
  type ScoringRules,
  type Timeline,
} from './scoring.js';

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
export const REQUEST_HASH_PATTERN = /^[0-9a-f]{64}$/;

export interface LeadAssessmentSnapshot {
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
  readonly breakdown: ScoreBreakdown;
  readonly rationale: string;
  readonly configurationVersion: number;
  readonly requestHash: string;
  readonly idempotencyKey: string | null;
  readonly evaluatedAt: Date;
}

export interface EvaluateLeadInput {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId?: string | null;
  readonly propertyType: PropertyType;
  readonly timeline: Timeline;
  readonly budgetCents?: number | null;
  readonly rules: ScoringRules;
  readonly configurationVersion: number;
  readonly requestHash: string;
  readonly idempotencyKey?: string | null;
  readonly now?: Date;
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function copyComponent(component: ScoreComponent): ScoreComponent {
  return { weight: component.weight, rating: component.rating, points: component.points };
}

function copyBreakdown(breakdown: ScoreBreakdown): ScoreBreakdown {
  return {
    propertyType: copyComponent(breakdown.propertyType),
    timeline: copyComponent(breakdown.timeline),
    budget: copyComponent(breakdown.budget),
  };
}

export function isValidIdempotencyKey(value: string): boolean {
  return IDEMPOTENCY_KEY_PATTERN.test(value);
}

function normalizeBudgetCents(value: number | null | undefined): number | null {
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

function requireComponent(component: ScoreComponent | undefined, field: string): ScoreComponent {
  if (component === undefined) {
    throw assessmentDataCorrupt(field);
  }
  const { weight, rating, points } = component;
  if (
    !Number.isFinite(weight) ||
    weight < 0 ||
    weight > 100 ||
    !Number.isFinite(rating) ||
    rating < 0 ||
    rating > 1 ||
    !Number.isFinite(points) ||
    points < 0 ||
    points > 100
  ) {
    throw assessmentDataCorrupt(field);
  }
  if (Math.abs(points - weight * rating) > 0.011) {
    throw assessmentDataCorrupt(field);
  }
  return copyComponent(component);
}

function requireRationale(value: string): string {
  if (value.trim().length === 0 || value.length > 4_000) {
    throw assessmentDataCorrupt('rationale');
  }
  return value;
}

/**
 * Immutable record of one lead grading decision.
 *
 * An assessment is append-only: re-scoring a lead creates a new record so the
 * score history, the rubric version and the exact criteria remain auditable.
 * Identity and timestamps are injected, keeping the aggregate deterministic in
 * tests.
 */
export class LeadAssessment {
  private constructor(private readonly snapshot: LeadAssessmentSnapshot) {}

  static evaluate(input: EvaluateLeadInput): LeadAssessment {
    if (!isUuid(input.id)) {
      throw invalidScoringInput('id', 'Assessment id must be a UUID');
    }
    if (!isUuid(input.tenantId)) {
      throw invalidScoringInput('tenantId', 'Tenant id must be a UUID');
    }

    const leadId = input.leadId ?? null;
    if (leadId !== null && !isUuid(leadId)) {
      throw invalidScoringInput('leadId', 'leadId must be a UUID');
    }
    if (!isPropertyType(input.propertyType)) {
      throw invalidScoringInput('propertyType', 'propertyType is not supported');
    }
    if (!isTimeline(input.timeline)) {
      throw invalidScoringInput('timeline', 'timeline is not supported');
    }
    if (!Number.isSafeInteger(input.configurationVersion) || input.configurationVersion < 0) {
      throw invalidScoringInput(
        'configurationVersion',
        'configurationVersion must be a non-negative integer',
      );
    }
    if (!REQUEST_HASH_PATTERN.test(input.requestHash)) {
      throw invalidScoringInput('requestHash', 'requestHash must be a SHA-256 hex digest');
    }

    const idempotencyKey = input.idempotencyKey ?? null;
    if (idempotencyKey !== null && !isValidIdempotencyKey(idempotencyKey)) {
      throw invalidScoringInput('idempotencyKey', 'idempotencyKey is not valid');
    }

    validateScoringRules(input.rules);
    const budgetCents = normalizeBudgetCents(input.budgetCents);
    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalidScoringInput('evaluatedAt', 'evaluatedAt must be a valid date');
    }

    const computation = computeScore(input.rules, input.propertyType, input.timeline, budgetCents);
    const warmth = deriveWarmth(computation.score, input.rules.warmthThresholds);
    const qualification = deriveQualification(
      computation.score,
      input.rules.qualificationThresholds,
    );

    return new LeadAssessment({
      id: input.id,
      tenantId: input.tenantId,
      leadId,
      propertyType: input.propertyType,
      timeline: input.timeline,
      budgetCents,
      budgetBand: computation.budgetBand,
      score: computation.score,
      confidence: computation.confidence,
      warmth,
      qualification,
      breakdown: copyBreakdown(computation.breakdown),
      rationale: buildRationale({
        propertyType: input.propertyType,
        timeline: input.timeline,
        budgetCents,
        computation,
        warmth,
        qualification,
      }),
      configurationVersion: input.configurationVersion,
      requestHash: input.requestHash,
      idempotencyKey,
      evaluatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: LeadAssessmentSnapshot): LeadAssessment {
    if (!isUuid(snapshot.id)) {
      throw assessmentDataCorrupt('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw assessmentDataCorrupt('tenant_id');
    }
    if (snapshot.leadId !== null && !isUuid(snapshot.leadId)) {
      throw assessmentDataCorrupt('lead_id');
    }
    if (!isPropertyType(snapshot.propertyType)) {
      throw assessmentDataCorrupt('property_type');
    }
    if (!isTimeline(snapshot.timeline)) {
      throw assessmentDataCorrupt('timeline');
    }
    if (!isBudgetBand(snapshot.budgetBand)) {
      throw assessmentDataCorrupt('budget_band');
    }
    if (snapshot.budgetCents !== null) {
      if (
        !Number.isSafeInteger(snapshot.budgetCents) ||
        snapshot.budgetCents < 0 ||
        snapshot.budgetCents > MAX_BUDGET_CENTS
      ) {
        throw assessmentDataCorrupt('budget_cents');
      }
      if (budgetBandFor(snapshot.budgetCents) !== snapshot.budgetBand) {
        throw assessmentDataCorrupt('budget_band');
      }
    } else if (snapshot.budgetBand !== 'unknown') {
      throw assessmentDataCorrupt('budget_band');
    }
    if (!Number.isSafeInteger(snapshot.score) || snapshot.score < 0 || snapshot.score > 100) {
      throw assessmentDataCorrupt('score');
    }
    if (
      !Number.isSafeInteger(snapshot.confidence) ||
      snapshot.confidence < 0 ||
      snapshot.confidence > 100
    ) {
      throw assessmentDataCorrupt('confidence');
    }
    if (!isLeadWarmth(snapshot.warmth)) {
      throw assessmentDataCorrupt('warmth');
    }
    if (!isQualification(snapshot.qualification)) {
      throw assessmentDataCorrupt('qualification');
    }
    if (!Number.isSafeInteger(snapshot.configurationVersion) || snapshot.configurationVersion < 0) {
      throw assessmentDataCorrupt('configuration_version');
    }
    if (!REQUEST_HASH_PATTERN.test(snapshot.requestHash)) {
      throw assessmentDataCorrupt('request_hash');
    }
    if (snapshot.idempotencyKey !== null && !isValidIdempotencyKey(snapshot.idempotencyKey)) {
      throw assessmentDataCorrupt('idempotency_key');
    }
    if (!isValidDate(snapshot.evaluatedAt)) {
      throw assessmentDataCorrupt('created_at');
    }

    const breakdown: ScoreBreakdown = {
      propertyType: requireComponent(snapshot.breakdown.propertyType, 'breakdown.propertyType'),
      timeline: requireComponent(snapshot.breakdown.timeline, 'breakdown.timeline'),
      budget: requireComponent(snapshot.breakdown.budget, 'breakdown.budget'),
    };

    return new LeadAssessment({
      id: snapshot.id,
      tenantId: snapshot.tenantId,
      leadId: snapshot.leadId,
      propertyType: snapshot.propertyType,
      timeline: snapshot.timeline,
      budgetCents: snapshot.budgetCents,
      budgetBand: snapshot.budgetBand,
      score: snapshot.score,
      confidence: snapshot.confidence,
      warmth: snapshot.warmth,
      qualification: snapshot.qualification,
      breakdown,
      rationale: requireRationale(snapshot.rationale),
      configurationVersion: snapshot.configurationVersion,
      requestHash: snapshot.requestHash,
      idempotencyKey: snapshot.idempotencyKey,
      evaluatedAt: copyDate(snapshot.evaluatedAt),
    });
  }

  get id(): string {
    return this.snapshot.id;
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get leadId(): string | null {
    return this.snapshot.leadId;
  }

  get propertyType(): PropertyType {
    return this.snapshot.propertyType;
  }

  get timeline(): Timeline {
    return this.snapshot.timeline;
  }

  get budgetCents(): number | null {
    return this.snapshot.budgetCents;
  }

  get budgetBand(): BudgetBand {
    return this.snapshot.budgetBand;
  }

  get score(): number {
    return this.snapshot.score;
  }

  get confidence(): number {
    return this.snapshot.confidence;
  }

  get warmth(): LeadWarmth {
    return this.snapshot.warmth;
  }

  get qualification(): Qualification {
    return this.snapshot.qualification;
  }

  get breakdown(): ScoreBreakdown {
    return copyBreakdown(this.snapshot.breakdown);
  }

  get rationale(): string {
    return this.snapshot.rationale;
  }

  get configurationVersion(): number {
    return this.snapshot.configurationVersion;
  }

  get requestHash(): string {
    return this.snapshot.requestHash;
  }

  get idempotencyKey(): string | null {
    return this.snapshot.idempotencyKey;
  }

  get evaluatedAt(): Date {
    return copyDate(this.snapshot.evaluatedAt);
  }

  get rubricVersion(): string {
    return SCORING_RUBRIC_VERSION;
  }

  toSnapshot(): LeadAssessmentSnapshot {
    return {
      id: this.snapshot.id,
      tenantId: this.snapshot.tenantId,
      leadId: this.snapshot.leadId,
      propertyType: this.snapshot.propertyType,
      timeline: this.snapshot.timeline,
      budgetCents: this.snapshot.budgetCents,
      budgetBand: this.snapshot.budgetBand,
      score: this.snapshot.score,
      confidence: this.snapshot.confidence,
      warmth: this.snapshot.warmth,
      qualification: this.snapshot.qualification,
      breakdown: copyBreakdown(this.snapshot.breakdown),
      rationale: this.snapshot.rationale,
      configurationVersion: this.snapshot.configurationVersion,
      requestHash: this.snapshot.requestHash,
      idempotencyKey: this.snapshot.idempotencyKey,
      evaluatedAt: copyDate(this.snapshot.evaluatedAt),
    };
  }
}
