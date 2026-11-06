import { randomUUID } from 'node:crypto';
import { AppError, type DomainEvent, type EventBus, type Logger } from '../../../shared/index.js';
import type { TenantVerification, TenantVerificationService } from '../../tenant/index.js';
import {
  BILLING_PLAN_LIST,
  requireBillingPlan,
  type BillingPlan,
  type BillingPlanCode,
} from '../domain/billing-plan.js';
import { isUuid } from '../domain/identifiers.js';
import { Invoice, type InvoiceStatus } from '../domain/invoice.js';
import { Subscription, type SubscriptionStatus } from '../domain/subscription.js';
import type {
  BillingGateway,
  BillingWebhookEvent,
  GatewaySubscription,
} from './ports/billing-gateway.js';
import type { BillingRepository } from './ports/billing-repository.js';

export interface SubscriptionSummary {
  readonly stripeSubscriptionId: string;
  readonly planCode: BillingPlanCode;
  readonly status: SubscriptionStatus;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean;
}

export interface InvoiceSummary {
  readonly id: string;
  readonly number: string | null;
  readonly status: InvoiceStatus;
  readonly currency: string;
  readonly amountDueCents: number;
  readonly amountPaidCents: number;
  readonly periodStart: Date | null;
  readonly periodEnd: Date | null;
  readonly hostedInvoiceUrl: string | null;
  readonly invoicePdfUrl: string | null;
  readonly createdAt: Date;
}

export type BillingEntitlementReason =
  'tenant_unknown' | 'tenant_inactive' | 'no_subscription' | SubscriptionStatus;

export interface BillingEntitlement {
  readonly allowed: boolean;
  readonly reason: BillingEntitlementReason;
  readonly planCode?: BillingPlanCode;
  readonly subscriptionStatus?: SubscriptionStatus;
}

export interface TenantBillingSummary {
  readonly tenantId: string;
  readonly tenant: TenantVerification;
  readonly subscription: SubscriptionSummary | null;
  readonly entitlement: BillingEntitlement;
}

export interface CheckoutSession {
  readonly id: string;
  readonly url: string;
  readonly planCode: BillingPlanCode;
}

export interface WebhookProcessingResult {
  readonly status: 'processed' | 'ignored' | 'duplicate';
}

/**
 * Narrow read contract other contexts may use to gate features. It never
 * exposes invoices, payment identifiers or plan administration.
 */
export interface BillingEntitlementService {
  getEntitlement(tenantId: string): Promise<BillingEntitlement>;
}

export interface BillingService extends BillingEntitlementService {
  listPlans(): readonly BillingPlan[];
  getTenantBilling(tenantId: string): Promise<TenantBillingSummary>;
  listInvoices(tenantId: string, limit?: number): Promise<readonly InvoiceSummary[]>;
  startCheckout(tenantId: string, planCode: string): Promise<CheckoutSession>;
  processWebhook(payload: Buffer, signature: string): Promise<WebhookProcessingResult>;
}

export const BILLING_EVENT_TYPES = {
  subscriptionChanged: 'billing.subscription.changed',
  paymentFailed: 'billing.payment.failed',
  invoiceChanged: 'billing.invoice.changed',
} as const;

export type BillingEventType = (typeof BILLING_EVENT_TYPES)[keyof typeof BILLING_EVENT_TYPES];

const MAX_INVOICE_LIMIT = 100;
const DEFAULT_INVOICE_LIMIT = 20;

function toSubscriptionSummary(subscription: Subscription): SubscriptionSummary {
  return {
    stripeSubscriptionId: subscription.stripeSubscriptionId,
    planCode: subscription.planCode,
    status: subscription.status,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  };
}

function toInvoiceSummary(invoice: Invoice): InvoiceSummary {
  return {
    id: invoice.id,
    number: invoice.number,
    status: invoice.status,
    currency: invoice.currency,
    amountDueCents: invoice.amountDueCents,
    amountPaidCents: invoice.amountPaidCents,
    periodStart: invoice.periodStart,
    periodEnd: invoice.periodEnd,
    hostedInvoiceUrl: invoice.hostedInvoiceUrl,
    invoicePdfUrl: invoice.invoicePdfUrl,
    createdAt: invoice.createdAt,
  };
}

function subscriptionEntitlement(subscription: Subscription | undefined): BillingEntitlement {
  if (subscription === undefined) {
    return { allowed: false, reason: 'no_subscription' };
  }

  return {
    allowed: subscription.isEntitled(),
    reason: subscription.status,
    planCode: subscription.planCode,
    subscriptionStatus: subscription.status,
  };
}

function entitlementFor(
  tenant: TenantVerification,
  subscription: Subscription | undefined,
): BillingEntitlement {
  if (tenant.status !== 'verified') {
    return {
      allowed: false,
      reason: tenant.status === 'unknown' ? 'tenant_unknown' : 'tenant_inactive',
    };
  }

  return subscriptionEntitlement(subscription);
}

function normalizeInvoiceLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_INVOICE_LIMIT;
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_INVOICE_LIMIT) {
    throw new AppError(`Invoice limit must be between 1 and ${MAX_INVOICE_LIMIT}`, {
      statusCode: 400,
      code: 'INVALID_INVOICE_LIMIT',
      details: { field: 'limit' },
    });
  }
  return limit;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Unknown webhook processing error';
  return message.slice(0, 1_000);
}

/**
 * Billing use cases. Tenant eligibility is checked through the tenant module's
 * public verification contract; no tenant table or internal type is touched.
 */
export class DefaultBillingService implements BillingService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway: BillingGateway,
    private readonly tenantVerification: TenantVerificationService,
    private readonly eventBus: EventBus,
    private readonly logger: Logger,
    private readonly checkoutSuccessUrl: string | undefined,
    private readonly checkoutCancelUrl: string | undefined,
  ) {}

  listPlans(): readonly BillingPlan[] {
    return BILLING_PLAN_LIST;
  }

  async getEntitlement(tenantId: string): Promise<BillingEntitlement> {
    const tenant = await this.tenantVerification.verify(tenantId);
    if (tenant.status !== 'verified') {
      return entitlementFor(tenant, undefined);
    }

    const subscription = await this.repository.findSubscriptionByTenantId(tenantId);
    return subscriptionEntitlement(subscription);
  }

  async getTenantBilling(tenantId: string): Promise<TenantBillingSummary> {
    const tenant = await this.tenantVerification.verify(tenantId);
    const subscription =
      tenant.status === 'unknown'
        ? undefined
        : await this.repository.findSubscriptionByTenantId(tenantId);

    return {
      tenantId,
      tenant,
      subscription: subscription === undefined ? null : toSubscriptionSummary(subscription),
      entitlement: entitlementFor(tenant, subscription),
    };
  }

  async listInvoices(tenantId: string, limit?: number): Promise<readonly InvoiceSummary[]> {
    const tenant = await this.tenantVerification.verify(tenantId);
    if (tenant.status === 'unknown') {
      throw new AppError('Tenant not found', {
        statusCode: 404,
        code: 'TENANT_NOT_FOUND',
      });
    }

    const invoices = await this.repository.findInvoicesByTenantId(
      tenantId,
      normalizeInvoiceLimit(limit),
    );

    return invoices.map(toInvoiceSummary);
  }

  async startCheckout(tenantId: string, planCode: string): Promise<CheckoutSession> {
    const tenant = await this.tenantVerification.verify(tenantId);
    if (tenant.status !== 'verified') {
      throw new AppError('Tenant must be active before starting checkout', {
        statusCode: 409,
        code: 'TENANT_NOT_ELIGIBLE',
        details: { tenantStatus: tenant.status },
      });
    }

    const plan = requireBillingPlan(planCode);
    const existing = await this.repository.findSubscriptionByTenantId(tenantId);
    if (existing !== undefined && existing.status !== 'canceled') {
      throw AppError.conflict(
        'Tenant already has a subscription; use the billing portal to change plan',
        'SUBSCRIPTION_ALREADY_EXISTS',
      );
    }

    if (this.checkoutSuccessUrl === undefined || this.checkoutCancelUrl === undefined) {
      throw new AppError('Billing checkout is not configured', {
        statusCode: 503,
        code: 'BILLING_CHECKOUT_NOT_CONFIGURED',
      });
    }

    const now = new Date();
    let customer = await this.repository.findCustomerByTenantId(tenantId);
    if (customer === undefined) {
      const created = await this.gateway.ensureCustomer(tenantId);
      customer = await this.repository.saveCustomer({
        tenantId,
        stripeCustomerId: created.stripeCustomerId,
        createdAt: now,
        updatedAt: now,
      });
    }

    const session = await this.gateway.createCheckoutSession({
      tenantId,
      planCode: plan.code,
      customerId: customer.stripeCustomerId,
      productName: plan.name,
      unitAmountCents: plan.unitAmountCents,
      currency: plan.currency,
      successUrl: this.checkoutSuccessUrl,
      cancelUrl: this.checkoutCancelUrl,
    });

    this.logger.info(
      { tenantId, planCode: plan.code, checkoutSessionId: session.id },
      'billing checkout session created',
    );

    return { id: session.id, url: session.url, planCode: plan.code };
  }

  async processWebhook(payload: Buffer, signature: string): Promise<WebhookProcessingResult> {
    const event = await this.gateway.parseWebhook(payload, signature);
    const claim = await this.repository.claimWebhookEvent({
      stripeEventId: event.id,
      eventType: event.type,
      payload: event,
    });

    if (claim === 'duplicate') {
      this.logger.info(
        { stripeEventId: event.id, eventType: event.type },
        'billing webhook already claimed; skipping duplicate',
      );
      return { status: 'duplicate' };
    }

    try {
      const result = await this.handleWebhookEvent(event);
      if (result === 'ignored') {
        await this.repository.markWebhookEventIgnored(event.id);
      } else {
        await this.repository.markWebhookEventProcessed(event.id);
      }
      return { status: result };
    } catch (error) {
      try {
        await this.repository.markWebhookEventFailed(event.id, errorMessage(error));
      } catch (markError) {
        this.logger.error(
          { err: markError, stripeEventId: event.id },
          'failed to record billing webhook failure',
        );
      }
      throw error;
    }
  }

  private async handleWebhookEvent(event: BillingWebhookEvent): Promise<'processed' | 'ignored'> {
    switch (event.kind) {
      case 'subscription':
        return this.applySubscription(event);
      case 'invoice':
        return this.applyInvoice(event);
      case 'ignored':
        this.logger.debug(
          { stripeEventId: event.id, eventType: event.type },
          'ignoring unsupported billing webhook',
        );
        return 'ignored';
    }
  }

  private async applySubscription(
    event: Extract<BillingWebhookEvent, { kind: 'subscription' }>,
  ): Promise<'processed' | 'ignored'> {
    const existing = await this.repository.findSubscriptionByStripeId(
      event.subscription.stripeSubscriptionId,
    );
    const tenantId = await this.resolveTenantId(event.subscription, existing);
    if (tenantId === undefined) {
      this.logger.warn(
        { stripeEventId: event.id, stripeCustomerId: event.subscription.stripeCustomerId },
        'subscription event does not map to a known tenant',
      );
      return 'ignored';
    }

    const planCode = event.subscription.planCode ?? existing?.planCode;
    if (planCode === undefined) {
      this.logger.warn(
        { stripeEventId: event.id, stripeSubscriptionId: event.subscription.stripeSubscriptionId },
        'subscription event is missing a known plan code',
      );
      return 'ignored';
    }

    const now = new Date();
    const subscription = Subscription.reconstitute({
      id: existing?.id ?? randomUUID(),
      tenantId,
      stripeSubscriptionId: event.subscription.stripeSubscriptionId,
      planCode,
      status: event.subscription.status,
      currentPeriodStart: event.subscription.currentPeriodStart,
      currentPeriodEnd: event.subscription.currentPeriodEnd,
      cancelAtPeriodEnd: event.subscription.cancelAtPeriodEnd,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

    const saved = await this.repository.saveSubscription(subscription);
    await this.publish(BILLING_EVENT_TYPES.subscriptionChanged, saved.tenantId, {
      tenantId: saved.tenantId,
      stripeSubscriptionId: saved.stripeSubscriptionId,
      planCode: saved.planCode,
      status: saved.status,
      cancelAtPeriodEnd: saved.cancelAtPeriodEnd,
    });
    this.logger.info(
      {
        tenantId: saved.tenantId,
        stripeSubscriptionId: saved.stripeSubscriptionId,
        status: saved.status,
      },
      'billing subscription projected',
    );

    return 'processed';
  }

  private async applyInvoice(
    event: Extract<BillingWebhookEvent, { kind: 'invoice' }>,
  ): Promise<'processed' | 'ignored'> {
    const customer = await this.repository.findCustomerByStripeId(event.invoice.stripeCustomerId);
    if (customer === undefined) {
      this.logger.warn(
        { stripeEventId: event.id, stripeCustomerId: event.invoice.stripeCustomerId },
        'invoice event does not map to a known tenant',
      );
      return 'ignored';
    }

    const now = new Date();
    const invoice = Invoice.reconstitute({
      id: randomUUID(),
      tenantId: customer.tenantId,
      stripeInvoiceId: event.invoice.stripeInvoiceId,
      stripeSubscriptionId: event.invoice.stripeSubscriptionId,
      number: event.invoice.number,
      status: event.invoice.status,
      currency: event.invoice.currency,
      amountDueCents: event.invoice.amountDueCents,
      amountPaidCents: event.invoice.amountPaidCents,
      periodStart: event.invoice.periodStart,
      periodEnd: event.invoice.periodEnd,
      hostedInvoiceUrl: event.invoice.hostedInvoiceUrl,
      invoicePdfUrl: event.invoice.invoicePdfUrl,
      createdAt: now,
      updatedAt: now,
    });

    const saved = await this.repository.saveInvoice(invoice);
    await this.publish(BILLING_EVENT_TYPES.invoiceChanged, customer.tenantId, {
      tenantId: customer.tenantId,
      stripeInvoiceId: saved.stripeInvoiceId,
      status: saved.status,
      amountDueCents: saved.amountDueCents,
      amountPaidCents: saved.amountPaidCents,
    });

    if (event.type === 'invoice.payment_failed' && event.invoice.stripeSubscriptionId !== null) {
      const subscription = await this.repository.findSubscriptionByStripeId(
        event.invoice.stripeSubscriptionId,
      );
      if (subscription !== undefined) {
        const updated = await this.repository.saveSubscription(subscription.markPastDue(now));
        await this.publish(BILLING_EVENT_TYPES.subscriptionChanged, updated.tenantId, {
          tenantId: updated.tenantId,
          stripeSubscriptionId: updated.stripeSubscriptionId,
          planCode: updated.planCode,
          status: updated.status,
          cancelAtPeriodEnd: updated.cancelAtPeriodEnd,
        });
      }

      await this.publish(BILLING_EVENT_TYPES.paymentFailed, customer.tenantId, {
        tenantId: customer.tenantId,
        stripeInvoiceId: saved.stripeInvoiceId,
        amountDueCents: saved.amountDueCents,
      });
    }

    this.logger.info(
      {
        tenantId: customer.tenantId,
        stripeInvoiceId: saved.stripeInvoiceId,
        status: saved.status,
      },
      'billing invoice projected',
    );

    return 'processed';
  }

  private async resolveTenantId(
    subscription: GatewaySubscription,
    existing: Subscription | undefined,
  ): Promise<string | undefined> {
    const metadataTenantId =
      subscription.tenantId !== undefined && isUuid(subscription.tenantId)
        ? subscription.tenantId
        : undefined;

    if (existing !== undefined) {
      if (metadataTenantId !== undefined && metadataTenantId !== existing.tenantId) {
        this.logger.warn(
          {
            stripeSubscriptionId: existing.stripeSubscriptionId,
            metadataTenantId,
            projectedTenantId: existing.tenantId,
          },
          'ignoring tenant_id metadata that conflicts with the existing projection',
        );
      }
      return existing.tenantId;
    }

    const customer = await this.repository.findCustomerByStripeId(subscription.stripeCustomerId);
    if (customer !== undefined) {
      if (metadataTenantId !== undefined && metadataTenantId !== customer.tenantId) {
        this.logger.warn(
          {
            stripeCustomerId: subscription.stripeCustomerId,
            metadataTenantId,
            mappedTenantId: customer.tenantId,
          },
          'subscription metadata tenant does not match the Stripe customer mapping',
        );
        return undefined;
      }
      return customer.tenantId;
    }

    return metadataTenantId;
  }

  private async publish(
    type: BillingEventType,
    tenantId: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const event: DomainEvent<BillingEventType, Readonly<Record<string, unknown>>> = {
      id: randomUUID(),
      type,
      occurredAt: new Date(),
      tenantId,
      payload,
    };

    await this.eventBus.publish(event);
  }
}
