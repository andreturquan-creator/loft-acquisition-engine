import { describe, expect, it, vi } from 'vitest';
import { createModules } from '../../src/bootstrap/modules.js';
import { DefaultBillingService } from '../../src/modules/billing/application/billing-service.js';
import type {
  BillingGateway,
  BillingWebhookEvent,
  CheckoutSessionInput,
  CheckoutSessionResult,
  GatewayCustomer,
} from '../../src/modules/billing/application/ports/billing-gateway.js';
import type {
  BillingCustomer,
  BillingRepository,
  WebhookClaimResult,
  WebhookEventClaim,
} from '../../src/modules/billing/application/ports/billing-repository.js';
import { requireBillingPlan } from '../../src/modules/billing/domain/billing-plan.js';
import type { Invoice } from '../../src/modules/billing/domain/invoice.js';
import {
  Subscription,
  type SubscriptionSnapshot,
} from '../../src/modules/billing/domain/subscription.js';
import { BillingModule } from '../../src/modules/billing/index.js';
import type {
  TenantVerification,
  TenantVerificationService,
} from '../../src/modules/tenant/index.js';
import type {
  Database,
  DomainEvent,
  EventBus,
  Logger,
  ModuleContext,
} from '../../src/shared/index.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const SUBSCRIPTION_ID = '11111111-1111-4111-8111-111111111111';
const CHECKED_AT = new Date('2026-01-01T00:00:00.000Z');
const PERIOD_END = new Date('2026-02-01T00:00:00.000Z');

class InMemoryBillingRepository implements BillingRepository {
  private readonly customers = new Map<string, BillingCustomer>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly invoices = new Map<string, Invoice>();
  private readonly webhookStatuses = new Map<
    string,
    'received' | 'processed' | 'ignored' | 'failed'
  >();

  findCustomerByTenantId(tenantId: string): Promise<BillingCustomer | undefined> {
    return Promise.resolve(this.customers.get(tenantId));
  }

  findCustomerByStripeId(stripeCustomerId: string): Promise<BillingCustomer | undefined> {
    return Promise.resolve(
      [...this.customers.values()].find(
        (customer) => customer.stripeCustomerId === stripeCustomerId,
      ),
    );
  }

  saveCustomer(customer: BillingCustomer): Promise<BillingCustomer> {
    this.customers.set(customer.tenantId, customer);
    return Promise.resolve(customer);
  }

  findSubscriptionByTenantId(tenantId: string): Promise<Subscription | undefined> {
    return Promise.resolve(
      [...this.subscriptions.values()].find((subscription) => subscription.tenantId === tenantId),
    );
  }

  findSubscriptionByStripeId(stripeSubscriptionId: string): Promise<Subscription | undefined> {
    return Promise.resolve(this.subscriptions.get(stripeSubscriptionId));
  }

  saveSubscription(subscription: Subscription): Promise<Subscription> {
    this.subscriptions.set(subscription.stripeSubscriptionId, subscription);
    return Promise.resolve(subscription);
  }

  findInvoicesByTenantId(tenantId: string, limit: number): Promise<readonly Invoice[]> {
    return Promise.resolve(
      [...this.invoices.values()]
        .filter((invoice) => invoice.tenantId === tenantId)
        .slice(0, limit),
    );
  }

  saveInvoice(invoice: Invoice): Promise<Invoice> {
    this.invoices.set(invoice.stripeInvoiceId, invoice);
    return Promise.resolve(invoice);
  }

  claimWebhookEvent(event: WebhookEventClaim): Promise<WebhookClaimResult> {
    const status = this.webhookStatuses.get(event.stripeEventId);
    if (status === undefined || status === 'failed') {
      this.webhookStatuses.set(event.stripeEventId, 'received');
      return Promise.resolve('process');
    }
    return Promise.resolve('duplicate');
  }

  markWebhookEventProcessed(stripeEventId: string): Promise<void> {
    this.webhookStatuses.set(stripeEventId, 'processed');
    return Promise.resolve();
  }

  markWebhookEventIgnored(stripeEventId: string): Promise<void> {
    this.webhookStatuses.set(stripeEventId, 'ignored');
    return Promise.resolve();
  }

  markWebhookEventFailed(stripeEventId: string, _errorMessage: string): Promise<void> {
    this.webhookStatuses.set(stripeEventId, 'failed');
    return Promise.resolve();
  }

  webhookStatus(stripeEventId: string): string | undefined {
    return this.webhookStatuses.get(stripeEventId);
  }

  invoiceCount(): number {
    return this.invoices.size;
  }
}

class FakeBillingGateway implements BillingGateway {
  readonly ensuredTenants: string[] = [];
  readonly checkoutInputs: CheckoutSessionInput[] = [];
  webhookEvent: BillingWebhookEvent | undefined = undefined;

  ensureCustomer(tenantId: string): Promise<GatewayCustomer> {
    this.ensuredTenants.push(tenantId);
    return Promise.resolve({ stripeCustomerId: `cus_${tenantId.slice(0, 8)}` });
  }

  createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    this.checkoutInputs.push(input);
    return Promise.resolve({
      id: 'cs_test_123',
      url: 'https://checkout.stripe.com/c/pay/cs_test_123',
    });
  }

  parseWebhook(): Promise<BillingWebhookEvent> {
    if (this.webhookEvent === undefined) {
      return Promise.reject(new Error('No webhook event configured for this test'));
    }
    return Promise.resolve(this.webhookEvent);
  }
}

function createLogger(): Logger {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
}

function createEventBus(): { bus: EventBus; events: DomainEvent[] } {
  const events: DomainEvent[] = [];
  const bus: EventBus = {
    publish(event) {
      events.push(event);
      return Promise.resolve();
    },
    subscribe() {
      return () => undefined;
    },
  };

  return { bus, events };
}

function createTenantVerification(
  status: 'verified' | 'inactive' | 'unknown',
): TenantVerificationService {
  return {
    verify(tenantId: string): Promise<TenantVerification> {
      const checkedAt = CHECKED_AT;
      switch (status) {
        case 'verified':
          return Promise.resolve({ tenantId, status, tenantStatus: 'active', checkedAt });
        case 'inactive':
          return Promise.resolve({ tenantId, status, tenantStatus: 'suspended', checkedAt });
        case 'unknown':
          return Promise.resolve({ tenantId, status, checkedAt });
      }
    },
  };
}

function createSubscription(overrides: Partial<SubscriptionSnapshot> = {}): Subscription {
  return Subscription.reconstitute({
    id: SUBSCRIPTION_ID,
    tenantId: TENANT_ID,
    stripeSubscriptionId: 'sub_1',
    planCode: 'growth',
    status: 'active',
    currentPeriodStart: CHECKED_AT,
    currentPeriodEnd: PERIOD_END,
    cancelAtPeriodEnd: false,
    createdAt: CHECKED_AT,
    updatedAt: CHECKED_AT,
    ...overrides,
  });
}

interface BuildOptions {
  readonly tenantStatus?: 'verified' | 'inactive' | 'unknown';
  readonly checkoutSuccessUrl?: string | null;
  readonly checkoutCancelUrl?: string | null;
}

function buildService(options: BuildOptions = {}): {
  service: DefaultBillingService;
  repository: InMemoryBillingRepository;
  gateway: FakeBillingGateway;
  events: DomainEvent[];
} {
  const repository = new InMemoryBillingRepository();
  const gateway = new FakeBillingGateway();
  const { bus, events } = createEventBus();
  const successUrl =
    options.checkoutSuccessUrl === null
      ? undefined
      : (options.checkoutSuccessUrl ?? 'https://app.example.com/billing/success');
  const cancelUrl =
    options.checkoutCancelUrl === null
      ? undefined
      : (options.checkoutCancelUrl ?? 'https://app.example.com/billing/cancel');

  return {
    service: new DefaultBillingService(
      repository,
      gateway,
      createTenantVerification(options.tenantStatus ?? 'verified'),
      bus,
      createLogger(),
      successUrl,
      cancelUrl,
    ),
    repository,
    gateway,
    events,
  };
}

function subscriptionWebhook(): BillingWebhookEvent {
  return {
    kind: 'subscription',
    id: 'evt_sub_1',
    type: 'customer.subscription.created',
    subscription: {
      stripeSubscriptionId: 'sub_1',
      stripeCustomerId: 'cus_1',
      tenantId: TENANT_ID,
      planCode: 'growth',
      status: 'active',
      currentPeriodStart: CHECKED_AT,
      currentPeriodEnd: PERIOD_END,
      cancelAtPeriodEnd: false,
    },
  };
}

function invoiceWebhook(type = 'invoice.payment_failed'): BillingWebhookEvent {
  return {
    kind: 'invoice',
    id: 'evt_inv_1',
    type,
    invoice: {
      stripeInvoiceId: 'in_1',
      stripeCustomerId: 'cus_1',
      stripeSubscriptionId: 'sub_1',
      number: 'INV-0001',
      status: 'open',
      currency: 'gbp',
      amountDueCents: 14_900,
      amountPaidCents: 0,
      periodStart: CHECKED_AT,
      periodEnd: PERIOD_END,
      hostedInvoiceUrl: 'https://invoice.stripe.com/i/in_1',
      invoicePdfUrl: null,
    },
  };
}

describe('billing domain', () => {
  it('rejects unknown plan codes', () => {
    expect(() => requireBillingPlan('enterprise')).toThrowError(/Unknown billing plan/);
  });

  it('entitles active and trialing subscriptions only', () => {
    expect(createSubscription().isEntitled()).toBe(true);
    expect(createSubscription({ status: 'trialing' }).isEntitled()).toBe(true);
    expect(createSubscription({ status: 'past_due' }).isEntitled()).toBe(false);
    expect(createSubscription({ status: 'canceled' }).isEntitled()).toBe(false);
  });

  it('marks a failed payment as past due but never revives a canceled subscription', () => {
    expect(createSubscription().markPastDue().status).toBe('past_due');
    expect(createSubscription({ status: 'canceled' }).markPastDue().status).toBe('canceled');
  });
});

describe('billing service', () => {
  it('publishes the server-owned plan catalogue', () => {
    const { service } = buildService();

    expect(service.listPlans().map((plan) => plan.code)).toEqual(['starter', 'growth', 'scale']);
    expect(service.listPlans()[0]).toMatchObject({ currency: 'gbp', interval: 'month' });
  });

  it('reports no_subscription for a verified tenant without a subscription', async () => {
    const { service } = buildService();

    await expect(service.getEntitlement(TENANT_ID)).resolves.toEqual({
      allowed: false,
      reason: 'no_subscription',
    });
  });

  it('derives entitlement from the subscription projection', async () => {
    const { service, repository } = buildService();
    await repository.saveSubscription(createSubscription());

    await expect(service.getEntitlement(TENANT_ID)).resolves.toMatchObject({
      allowed: true,
      reason: 'active',
      planCode: 'growth',
      subscriptionStatus: 'active',
    });
  });

  it('reports tenant_inactive without querying billing state', async () => {
    const { service } = buildService({ tenantStatus: 'inactive' });

    await expect(service.getEntitlement(TENANT_ID)).resolves.toEqual({
      allowed: false,
      reason: 'tenant_inactive',
    });
  });

  it('creates the Stripe customer and checkout session for an active tenant', async () => {
    const { service, gateway, repository } = buildService();

    const session = await service.startCheckout(TENANT_ID, 'growth');

    expect(session).toEqual({
      id: 'cs_test_123',
      url: 'https://checkout.stripe.com/c/pay/cs_test_123',
      planCode: 'growth',
    });
    expect(gateway.ensuredTenants).toEqual([TENANT_ID]);
    expect(gateway.checkoutInputs[0]).toMatchObject({
      tenantId: TENANT_ID,
      planCode: 'growth',
      unitAmountCents: 14_900,
      currency: 'gbp',
      successUrl: 'https://app.example.com/billing/success',
    });
    await expect(repository.findCustomerByTenantId(TENANT_ID)).resolves.toMatchObject({
      stripeCustomerId: expect.stringMatching(/^cus_/),
    });
  });

  it('refuses checkout for an inactive tenant or an unknown plan', async () => {
    const inactive = buildService({ tenantStatus: 'inactive' });
    await expect(inactive.service.startCheckout(TENANT_ID, 'growth')).rejects.toMatchObject({
      code: 'TENANT_NOT_ELIGIBLE',
      statusCode: 409,
    });

    const { service } = buildService();
    await expect(service.startCheckout(TENANT_ID, 'enterprise')).rejects.toMatchObject({
      code: 'UNKNOWN_BILLING_PLAN',
      statusCode: 400,
    });
  });

  it('refuses checkout when redirect URLs are not configured', async () => {
    const { service } = buildService({
      checkoutSuccessUrl: null,
      checkoutCancelUrl: null,
    });

    await expect(service.startCheckout(TENANT_ID, 'growth')).rejects.toMatchObject({
      code: 'BILLING_CHECKOUT_NOT_CONFIGURED',
      statusCode: 503,
    });
  });

  it('projects subscription webhooks and ignores duplicate deliveries', async () => {
    const { service, gateway, repository, events } = buildService();
    gateway.webhookEvent = subscriptionWebhook();

    const first = await service.processWebhook(Buffer.from('{}'), 'signature');
    const duplicate = await service.processWebhook(Buffer.from('{}'), 'signature');

    expect(first.status).toBe('processed');
    expect(duplicate.status).toBe('duplicate');
    await expect(repository.findSubscriptionByStripeId('sub_1')).resolves.toMatchObject({
      tenantId: TENANT_ID,
      planCode: 'growth',
      status: 'active',
    });
    expect(repository.webhookStatus('evt_sub_1')).toBe('processed');
    expect(events.map((event) => event.type)).toContain('billing.subscription.changed');
  });

  it('projects invoices and marks the subscription past due on payment failure', async () => {
    const { service, gateway, repository, events } = buildService();
    const now = CHECKED_AT;
    await repository.saveCustomer({
      tenantId: TENANT_ID,
      stripeCustomerId: 'cus_1',
      createdAt: now,
      updatedAt: now,
    });
    await repository.saveSubscription(createSubscription());
    gateway.webhookEvent = invoiceWebhook();

    const result = await service.processWebhook(Buffer.from('{}'), 'signature');

    expect(result.status).toBe('processed');
    await expect(repository.findSubscriptionByStripeId('sub_1')).resolves.toMatchObject({
      status: 'past_due',
    });
    expect(repository.invoiceCount()).toBe(1);
    await expect(service.listInvoices(TENANT_ID, 10)).resolves.toEqual([
      expect.objectContaining({
        number: 'INV-0001',
        status: 'open',
        amountDueCents: 14_900,
      }),
    ]);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        'billing.invoice.changed',
        'billing.subscription.changed',
        'billing.payment.failed',
      ]),
    );
  });

  it('ignores invoice events for unknown Stripe customers', async () => {
    const { service, gateway, repository, events } = buildService();
    gateway.webhookEvent = invoiceWebhook('invoice.paid');

    const result = await service.processWebhook(Buffer.from('{}'), 'signature');

    expect(result.status).toBe('ignored');
    expect(repository.webhookStatus('evt_inv_1')).toBe('ignored');
    expect(events).toEqual([]);
  });
});

describe('BillingModule', () => {
  it('exposes the AppModule contract and lifecycle-aware health', () => {
    const { bus } = createEventBus();
    const database: Database = {
      query: vi.fn(),
      transaction: vi.fn(),
      ping: vi.fn(() => Promise.resolve()),
      close: vi.fn(() => Promise.resolve()),
    };
    const context: ModuleContext = {
      logger: createLogger(),
      database,
      eventBus: bus,
    };
    const module = new BillingModule(context, {
      tenantVerification: createTenantVerification('verified'),
      stripe: {},
    });

    expect(module.name).toBe('billing');
    expect(module.mountPath).toBe('/billing');
    expect(module.register()).toBe(module.router);
    expect(module.health().status).toBe('degraded');

    module.start();
    expect(module.health()).toMatchObject({
      status: 'up',
      details: { providerConfigured: false, checkoutConfigured: false },
    });

    module.stop();
    expect(module.health().status).toBe('degraded');
  });
});

describe('module registry', () => {
  it('composes every module in canonical order and requires tenant for billing', () => {
    const { bus } = createEventBus();
    const database: Database = {
      query: vi.fn(),
      transaction: vi.fn(),
      ping: vi.fn(() => Promise.resolve()),
      close: vi.fn(() => Promise.resolve()),
    };
    const context: ModuleContext = { logger: createLogger(), database, eventBus: bus };

    expect(createModules(context).map((module) => module.name)).toEqual([
      'tenant',
      'billing',
      'discovery',
      'ai-engine',
      'outreach',
      'crm',
    ]);
    expect(() => createModules(context, ['billing'])).toThrow(/requires the tenant module/);
  });
});
