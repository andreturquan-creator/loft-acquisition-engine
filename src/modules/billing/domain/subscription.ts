import { AppError } from '../../../shared/index.js';
import { isBillingPlanCode, type BillingPlanCode } from './billing-plan.js';
import { isUuid } from './identifiers.js';

export const SUBSCRIPTION_STATUSES = [
  'trialing',
  'active',
  'past_due',
  'canceled',
  'incomplete',
  'unpaid',
] as const;

export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export interface SubscriptionSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly stripeSubscriptionId: string;
  readonly planCode: BillingPlanCode;
  readonly status: SubscriptionStatus;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function subscriptionDataCorruption(field: string): AppError {
  return new AppError(`Stored subscription has an invalid ${field}`, {
    statusCode: 500,
    code: 'BILLING_DATA_CORRUPT',
    details: { field },
  });
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

export function isSubscriptionStatus(value: unknown): value is SubscriptionStatus {
  return typeof value === 'string' && (SUBSCRIPTION_STATUSES as readonly string[]).includes(value);
}

/**
 * Local projection of a Stripe subscription.
 *
 * Stripe remains the payment source of truth; this aggregate enforces the
 * statuses and period invariants the rest of the product relies on and exposes
 * a single entitlement decision.
 */
export class Subscription {
  private constructor(private readonly snapshot: SubscriptionSnapshot) {}

  static reconstitute(snapshot: SubscriptionSnapshot): Subscription {
    if (!isUuid(snapshot.id)) {
      throw subscriptionDataCorruption('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw subscriptionDataCorruption('tenant_id');
    }
    if (snapshot.stripeSubscriptionId.trim().length === 0) {
      throw subscriptionDataCorruption('stripe_subscription_id');
    }
    if (!isBillingPlanCode(snapshot.planCode)) {
      throw subscriptionDataCorruption('plan_code');
    }
    if (!isSubscriptionStatus(snapshot.status)) {
      throw subscriptionDataCorruption('status');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw subscriptionDataCorruption('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw subscriptionDataCorruption('updated_at');
    }
    if (snapshot.currentPeriodStart !== null && !isValidDate(snapshot.currentPeriodStart)) {
      throw subscriptionDataCorruption('current_period_start');
    }
    if (snapshot.currentPeriodEnd !== null && !isValidDate(snapshot.currentPeriodEnd)) {
      throw subscriptionDataCorruption('current_period_end');
    }
    if (
      snapshot.currentPeriodStart !== null &&
      snapshot.currentPeriodEnd !== null &&
      snapshot.currentPeriodEnd.getTime() < snapshot.currentPeriodStart.getTime()
    ) {
      throw subscriptionDataCorruption('current_period');
    }

    return new Subscription({
      ...snapshot,
      currentPeriodStart:
        snapshot.currentPeriodStart === null ? null : copyDate(snapshot.currentPeriodStart),
      currentPeriodEnd:
        snapshot.currentPeriodEnd === null ? null : copyDate(snapshot.currentPeriodEnd),
      createdAt: copyDate(snapshot.createdAt),
      updatedAt: copyDate(snapshot.updatedAt),
    });
  }

  get id(): string {
    return this.snapshot.id;
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get stripeSubscriptionId(): string {
    return this.snapshot.stripeSubscriptionId;
  }

  get planCode(): BillingPlanCode {
    return this.snapshot.planCode;
  }

  get status(): SubscriptionStatus {
    return this.snapshot.status;
  }

  get currentPeriodStart(): Date | null {
    return this.snapshot.currentPeriodStart === null
      ? null
      : copyDate(this.snapshot.currentPeriodStart);
  }

  get currentPeriodEnd(): Date | null {
    return this.snapshot.currentPeriodEnd === null
      ? null
      : copyDate(this.snapshot.currentPeriodEnd);
  }

  get cancelAtPeriodEnd(): boolean {
    return this.snapshot.cancelAtPeriodEnd;
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isEntitled(): boolean {
    return this.snapshot.status === 'active' || this.snapshot.status === 'trialing';
  }

  /**
   * Applies a failed payment. A canceled subscription never comes back to life
   * through a late invoice event; a new checkout is required.
   */
  markPastDue(now: Date = new Date()): Subscription {
    if (this.snapshot.status === 'canceled' || this.snapshot.status === 'past_due') {
      return this;
    }

    return new Subscription({
      ...this.snapshot,
      status: 'past_due',
      updatedAt: copyDate(now),
    });
  }
}
