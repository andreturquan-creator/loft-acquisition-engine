/**
 * The scoring vocabulary the ai-engine publishes, mirrored locally.
 *
 * Outreach deliberately does not import the ai-engine: consuming a bounded
 * context's internal enums would couple the two modules at compile time. The
 * event payload is validated at the application edge and mapped onto this
 * anti-corruption vocabulary instead.
 */
export const LEAD_WARMTH_LEVELS = ['hot', 'warm', 'cool', 'cold'] as const;

export type LeadWarmth = (typeof LEAD_WARMTH_LEVELS)[number];

export const LEAD_QUALIFICATIONS = ['qualified', 'nurture', 'disqualified'] as const;

export type LeadQualification = (typeof LEAD_QUALIFICATIONS)[number];

export const LEAD_STATUSES = [
  'new',
  'contact_attempted',
  'qualified',
  'unqualified',
  'converted',
  'archived',
] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];

const WARMTH_RANK: Readonly<Record<LeadWarmth, number>> = Object.freeze({
  hot: 4,
  warm: 3,
  cool: 2,
  cold: 1,
});

const QUALIFICATION_RANK: Readonly<Record<LeadQualification, number>> = Object.freeze({
  qualified: 3,
  nurture: 2,
  disqualified: 1,
});

export function isLeadWarmth(value: unknown): value is LeadWarmth {
  return typeof value === 'string' && (LEAD_WARMTH_LEVELS as readonly string[]).includes(value);
}

export function isLeadQualification(value: unknown): value is LeadQualification {
  return typeof value === 'string' && (LEAD_QUALIFICATIONS as readonly string[]).includes(value);
}

export function isLeadStatus(value: unknown): value is LeadStatus {
  return typeof value === 'string' && (LEAD_STATUSES as readonly string[]).includes(value);
}

export function meetsMinimumWarmth(warmth: LeadWarmth, minimum: LeadWarmth | null): boolean {
  return minimum === null || WARMTH_RANK[warmth] >= WARMTH_RANK[minimum];
}

export function meetsMinimumQualification(
  qualification: LeadQualification,
  minimum: LeadQualification | null,
): boolean {
  return minimum === null || QUALIFICATION_RANK[qualification] >= QUALIFICATION_RANK[minimum];
}

/**
 * A lead is contactable while it is still being worked. `converted` leads are
 * excluded because outreach to a booked customer must be an explicit,
 * transactional message rather than an automated sequence step.
 */
export function isLeadContactableStatus(status: LeadStatus): boolean {
  return status === 'new' || status === 'contact_attempted' || status === 'qualified';
}
