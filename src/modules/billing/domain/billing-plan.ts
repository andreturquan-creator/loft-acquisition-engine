import { AppError } from '../../../shared/index.js';

export const BILLING_PLAN_CODES = ['starter', 'growth', 'scale'] as const;

export type BillingPlanCode = (typeof BILLING_PLAN_CODES)[number];

export interface BillingPlanEntitlements {
  readonly activeCampaigns: number;
  readonly qualifiedLeadsPerMonth: number;
  readonly teamSeats: number;
}

export interface BillingPlan {
  readonly code: BillingPlanCode;
  readonly name: string;
  readonly description: string;
  readonly unitAmountCents: number;
  readonly currency: string;
  readonly interval: 'month';
  readonly entitlements: BillingPlanEntitlements;
}

/**
 * Product catalogue owned by billing. Amounts are in minor units and are
 * deliberately server-side: clients choose a plan code, never a price.
 */
export const BILLING_PLANS = {
  starter: {
    code: 'starter',
    name: 'Starter',
    description: 'For sole traders validating their first loft pipeline.',
    unitAmountCents: 4_900,
    currency: 'gbp',
    interval: 'month',
    entitlements: {
      activeCampaigns: 1,
      qualifiedLeadsPerMonth: 150,
      teamSeats: 2,
    },
  },
  growth: {
    code: 'growth',
    name: 'Growth',
    description: 'For growing contractors running multiple live campaigns.',
    unitAmountCents: 14_900,
    currency: 'gbp',
    interval: 'month',
    entitlements: {
      activeCampaigns: 5,
      qualifiedLeadsPerMonth: 750,
      teamSeats: 8,
    },
  },
  scale: {
    code: 'scale',
    name: 'Scale',
    description: 'For established teams that need volume and seat headroom.',
    unitAmountCents: 39_900,
    currency: 'gbp',
    interval: 'month',
    entitlements: {
      activeCampaigns: 20,
      qualifiedLeadsPerMonth: 3_000,
      teamSeats: 25,
    },
  },
} as const satisfies Record<BillingPlanCode, BillingPlan>;

export const BILLING_PLAN_LIST: readonly BillingPlan[] = BILLING_PLAN_CODES.map(
  (code) => BILLING_PLANS[code],
);

export function isBillingPlanCode(value: unknown): value is BillingPlanCode {
  return typeof value === 'string' && (BILLING_PLAN_CODES as readonly string[]).includes(value);
}

export function requireBillingPlan(code: string): BillingPlan {
  if (!isBillingPlanCode(code)) {
    throw new AppError('Unknown billing plan', {
      statusCode: 400,
      code: 'UNKNOWN_BILLING_PLAN',
      details: { planCode: code },
    });
  }

  return BILLING_PLANS[code];
}
