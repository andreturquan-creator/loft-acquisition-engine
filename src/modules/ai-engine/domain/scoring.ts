import { invalidScoringConfiguration } from './errors.js';

/**
 * Deterministic lead-warmth rubric.
 *
 * A loft contractor's best enquiries share three attributes: a property that can
 * physically take a loft conversion, a near-term timeline, and a budget that can
 * fund the work. The rubric rates each attribute in [0, 1], multiplies it by a
 * tenant-configurable weight and normalises the result to 0-100. Keeping the
 * rules pure and deterministic makes a score reproducible for audits and lets the
 * test suite pin exact outcomes.
 */

export const PROPERTY_TYPES = [
  'detached',
  'semi_detached',
  'terraced',
  'bungalow',
  'flat',
  'other',
] as const;

export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const TIMELINES = [
  'immediate',
  'within_3_months',
  'within_6_months',
  'within_12_months',
  'beyond_12_months',
  'unknown',
] as const;

export type Timeline = (typeof TIMELINES)[number];

export const BUDGET_BANDS = ['under_20k', '20k_40k', '40k_60k', '60k_plus', 'unknown'] as const;

export type BudgetBand = (typeof BUDGET_BANDS)[number];

export const LEAD_WARMTH_LEVELS = ['hot', 'warm', 'cool', 'cold'] as const;

export type LeadWarmth = (typeof LEAD_WARMTH_LEVELS)[number];

export const QUALIFICATIONS = ['qualified', 'nurture', 'disqualified'] as const;

export type Qualification = (typeof QUALIFICATIONS)[number];

/**
 * Highest budget accepted by the API. It is an upper bound for input validation,
 * not a business ceiling; budgets above the top band all rate equally.
 */
export const MAX_BUDGET_CENTS = 100_000_000;

export const SCORING_ENGINE = 'deterministic-rubric';
export const SCORING_RUBRIC_VERSION = 'rubric-v1';

/**
 * Loft-conversion suitability. Flats and maisonettes rarely have the structural
 * headroom for a loft conversion, while detached and semi-detached houses are the
 * strongest candidates.
 */
export const PROPERTY_TYPE_RATINGS: Readonly<Record<PropertyType, number>> = Object.freeze({
  detached: 1,
  semi_detached: 0.9,
  bungalow: 0.85,
  terraced: 0.75,
  flat: 0.2,
  other: 0.4,
});

/**
 * Buying intent decays with time. `unknown` contributes no rating but is tracked
 * separately as missing evidence through the confidence metric.
 */
export const TIMELINE_RATINGS: Readonly<Record<Timeline, number>> = Object.freeze({
  immediate: 1,
  within_3_months: 0.9,
  within_6_months: 0.7,
  within_12_months: 0.4,
  beyond_12_months: 0.15,
  unknown: 0,
});

export const BUDGET_BAND_RATINGS: Readonly<Record<BudgetBand, number>> = Object.freeze({
  under_20k: 0.15,
  '20k_40k': 0.5,
  '40k_60k': 0.8,
  '60k_plus': 1,
  unknown: 0,
});

export interface ScoringWeights {
  readonly propertyType: number;
  readonly timeline: number;
  readonly budget: number;
}

export interface WarmthThresholds {
  readonly hot: number;
  readonly warm: number;
  readonly cool: number;
}

export interface QualificationThresholds {
  readonly qualified: number;
  readonly nurture: number;
}

export interface ScoringRules {
  readonly weights: ScoringWeights;
  readonly warmthThresholds: WarmthThresholds;
  readonly qualificationThresholds: QualificationThresholds;
}

const DEFAULT_WEIGHTS: ScoringWeights = Object.freeze({
  propertyType: 40,
  timeline: 30,
  budget: 30,
});

const DEFAULT_WARMTH_THRESHOLDS: WarmthThresholds = Object.freeze({
  hot: 80,
  warm: 60,
  cool: 40,
});

const DEFAULT_QUALIFICATION_THRESHOLDS: QualificationThresholds = Object.freeze({
  qualified: 70,
  nurture: 40,
});

export const DEFAULT_SCORING_RULES: ScoringRules = Object.freeze({
  weights: DEFAULT_WEIGHTS,
  warmthThresholds: DEFAULT_WARMTH_THRESHOLDS,
  qualificationThresholds: DEFAULT_QUALIFICATION_THRESHOLDS,
});

export interface ScoreComponent {
  readonly weight: number;
  readonly rating: number;
  readonly points: number;
}

export interface ScoreBreakdown {
  readonly propertyType: ScoreComponent;
  readonly timeline: ScoreComponent;
  readonly budget: ScoreComponent;
}

export interface ScoreComputation {
  readonly score: number;
  readonly confidence: number;
  readonly budgetBand: BudgetBand;
  readonly breakdown: ScoreBreakdown;
}

export interface RuleViolation {
  readonly field: string;
  readonly message: string;
}

export function isPropertyType(value: unknown): value is PropertyType {
  return typeof value === 'string' && (PROPERTY_TYPES as readonly string[]).includes(value);
}

export function isTimeline(value: unknown): value is Timeline {
  return typeof value === 'string' && (TIMELINES as readonly string[]).includes(value);
}

export function isBudgetBand(value: unknown): value is BudgetBand {
  return typeof value === 'string' && (BUDGET_BANDS as readonly string[]).includes(value);
}

export function isLeadWarmth(value: unknown): value is LeadWarmth {
  return typeof value === 'string' && (LEAD_WARMTH_LEVELS as readonly string[]).includes(value);
}

export function isQualification(value: unknown): value is Qualification {
  return typeof value === 'string' && (QUALIFICATIONS as readonly string[]).includes(value);
}

function normalizeToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Maps the free-text property type captured by a lead form onto the rubric's
 * vocabulary. Unknown values return `undefined` instead of silently becoming
 * "other", so the caller can decide whether to reject the request or fall back.
 */
export function normalizePropertyType(value: string | null | undefined): PropertyType | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  switch (normalizeToken(value)) {
    case 'detached':
    case 'detached_house':
      return 'detached';
    case 'semi':
    case 'semi_detached':
    case 'semi_detached_house':
    case 'semidetached':
      return 'semi_detached';
    case 'terraced':
    case 'terraced_house':
    case 'terrace':
    case 'end_of_terrace':
    case 'end_terraced':
    case 'mid_terrace':
    case 'mid_terraced':
      return 'terraced';
    case 'bungalow':
      return 'bungalow';
    case 'flat':
    case 'apartment':
    case 'maisonette':
      return 'flat';
    case 'other':
    case 'unknown':
      return 'other';
    default:
      return undefined;
  }
}

export function normalizeTimeline(value: string | null | undefined): Timeline | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  switch (normalizeToken(value)) {
    case 'immediate':
    case 'immediately':
    case 'now':
    case 'asap':
      return 'immediate';
    case 'within_3_months':
    case 'three_months':
    case '3_months':
      return 'within_3_months';
    case 'within_6_months':
    case 'six_months':
    case '6_months':
      return 'within_6_months';
    case 'within_12_months':
    case 'twelve_months':
    case '12_months':
      return 'within_12_months';
    case 'beyond_12_months':
    case 'more_than_12_months':
    case 'later':
      return 'beyond_12_months';
    case 'unknown':
      return 'unknown';
    default:
      return undefined;
  }
}

const TWENTY_THOUSAND_PENCE = 2_000_000;
const FORTY_THOUSAND_PENCE = 4_000_000;
const SIXTY_THOUSAND_PENCE = 6_000_000;

export function budgetBandFor(budgetCents: number | null): BudgetBand {
  if (budgetCents === null) {
    return 'unknown';
  }
  if (budgetCents < TWENTY_THOUSAND_PENCE) {
    return 'under_20k';
  }
  if (budgetCents < FORTY_THOUSAND_PENCE) {
    return '20k_40k';
  }
  if (budgetCents < SIXTY_THOUSAND_PENCE) {
    return '40k_60k';
  }
  return '60k_plus';
}

function weightViolation(field: string, value: number): RuleViolation | undefined {
  return Number.isSafeInteger(value) && value >= 0 && value <= 100
    ? undefined
    : { field, message: `${field} must be an integer between 0 and 100` };
}

function thresholdViolation(field: string, value: number): RuleViolation | undefined {
  return Number.isSafeInteger(value) && value >= 0 && value <= 100
    ? undefined
    : { field, message: `${field} must be an integer between 0 and 100` };
}

/**
 * Pure structural + semantic validation of a rule set. Returning a violation
 * instead of throwing lets the aggregate turn it into a 400 for new input and a
 * 500 for corrupted stored data.
 */
export function ruleViolation(rules: ScoringRules): RuleViolation | undefined {
  const weightChecks: readonly (readonly [string, number])[] = [
    ['weights.propertyType', rules.weights.propertyType],
    ['weights.timeline', rules.weights.timeline],
    ['weights.budget', rules.weights.budget],
  ];

  for (const [field, value] of weightChecks) {
    const violation = weightViolation(field, value);
    if (violation !== undefined) {
      return violation;
    }
  }

  const totalWeight = rules.weights.propertyType + rules.weights.timeline + rules.weights.budget;
  if (totalWeight !== 100) {
    return { field: 'weights', message: 'Scoring weights must sum to 100' };
  }

  const thresholdChecks: readonly (readonly [string, number])[] = [
    ['warmthThresholds.hot', rules.warmthThresholds.hot],
    ['warmthThresholds.warm', rules.warmthThresholds.warm],
    ['warmthThresholds.cool', rules.warmthThresholds.cool],
    ['qualificationThresholds.qualified', rules.qualificationThresholds.qualified],
    ['qualificationThresholds.nurture', rules.qualificationThresholds.nurture],
  ];

  for (const [field, value] of thresholdChecks) {
    const violation = thresholdViolation(field, value);
    if (violation !== undefined) {
      return violation;
    }
  }

  if (rules.warmthThresholds.cool < 1) {
    return {
      field: 'warmthThresholds.cool',
      message: 'warmthThresholds.cool must be at least 1',
    };
  }
  if (
    rules.warmthThresholds.hot < rules.warmthThresholds.warm ||
    rules.warmthThresholds.warm < rules.warmthThresholds.cool
  ) {
    return {
      field: 'warmthThresholds',
      message: 'Warmth thresholds must satisfy hot >= warm >= cool',
    };
  }
  if (rules.qualificationThresholds.qualified < rules.qualificationThresholds.nurture) {
    return {
      field: 'qualificationThresholds',
      message: 'qualificationThresholds.qualified must be >= nurture',
    };
  }

  return undefined;
}

export function validateScoringRules(rules: ScoringRules): void {
  const violation = ruleViolation(rules);
  if (violation !== undefined) {
    throw invalidScoringConfiguration(violation.field, violation.message);
  }
}

function roundToTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function component(weight: number, rating: number): ScoreComponent {
  return {
    weight,
    rating,
    points: roundToTwoDecimals(weight * rating),
  };
}

/**
 * Applies the rubric. `confidence` reports how much of the weighted evidence was
 * actually present: a lead with no timeline or budget can still score, but its
 * confidence falls, which prevents a high score from hiding missing evidence.
 */
export function computeScore(
  rules: ScoringRules,
  propertyType: PropertyType,
  timeline: Timeline,
  budgetCents: number | null,
): ScoreComputation {
  const propertyRating = PROPERTY_TYPE_RATINGS[propertyType];
  const timelineRating = TIMELINE_RATINGS[timeline];
  const budgetBand = budgetBandFor(budgetCents);
  const budgetRating = BUDGET_BAND_RATINGS[budgetBand];

  const totalWeight = rules.weights.propertyType + rules.weights.timeline + rules.weights.budget;
  const earned =
    rules.weights.propertyType * propertyRating +
    rules.weights.timeline * timelineRating +
    rules.weights.budget * budgetRating;

  const knownWeight =
    rules.weights.propertyType +
    (timeline === 'unknown' ? 0 : rules.weights.timeline) +
    (budgetCents === null ? 0 : rules.weights.budget);

  return {
    score: Math.round((earned / totalWeight) * 100),
    confidence: Math.round((knownWeight / totalWeight) * 100),
    budgetBand,
    breakdown: {
      propertyType: component(rules.weights.propertyType, propertyRating),
      timeline: component(rules.weights.timeline, timelineRating),
      budget: component(rules.weights.budget, budgetRating),
    },
  };
}

export function deriveWarmth(score: number, thresholds: WarmthThresholds): LeadWarmth {
  if (score >= thresholds.hot) {
    return 'hot';
  }
  if (score >= thresholds.warm) {
    return 'warm';
  }
  if (score >= thresholds.cool) {
    return 'cool';
  }
  return 'cold';
}

export function deriveQualification(
  score: number,
  thresholds: QualificationThresholds,
): Qualification {
  if (score >= thresholds.qualified) {
    return 'qualified';
  }
  if (score >= thresholds.nurture) {
    return 'nurture';
  }
  return 'disqualified';
}

function formatPoints(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function formatPounds(cents: number): string {
  const pounds = Math.floor(cents / 100);
  const pence = cents % 100;
  const grouped = String(pounds).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return pence === 0 ? `£${grouped}` : `£${grouped}.${String(pence).padStart(2, '0')}`;
}

/**
 * Human-readable, PII-free explanation of a score. It is deterministic so an
 * operator can compare two evaluations without needing a model call.
 */
export function buildRationale(input: {
  readonly propertyType: PropertyType;
  readonly timeline: Timeline;
  readonly budgetCents: number | null;
  readonly computation: ScoreComputation;
  readonly warmth: LeadWarmth;
  readonly qualification: Qualification;
}): string {
  const { breakdown, budgetBand } = input.computation;
  const budgetLabel = input.budgetCents === null ? 'unknown' : formatPounds(input.budgetCents);

  return [
    `Property ${input.propertyType} contributed ${formatPoints(breakdown.propertyType.points)} of ${breakdown.propertyType.weight} points.`,
    `Timeline ${input.timeline} contributed ${formatPoints(breakdown.timeline.points)} of ${breakdown.timeline.weight} points.`,
    `Budget ${budgetLabel} (${budgetBand}) contributed ${formatPoints(breakdown.budget.points)} of ${breakdown.budget.weight} points.`,
    `Rubric ${SCORING_RUBRIC_VERSION} scored ${input.computation.score} of 100 with ${input.computation.confidence}% criteria confidence: ${input.qualification}, ${input.warmth}.`,
  ].join(' ');
}
