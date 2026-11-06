import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { StripeBillingGateway } from '../../src/modules/billing/infrastructure/stripe-billing-gateway.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const SECRET_KEY = 'sk_test_loft_acquisition_engine';
const WEBHOOK_SECRET = 'whsec_loft_acquisition_engine';
const PERIOD_START_SECONDS = 1_767_225_600;
const PERIOD_END_SECONDS = 1_769_817_600;

interface Failure {
  readonly statusCode: number;
  readonly code: string;
}

async function captureFailure(action: () => unknown): Promise<Failure> {
  try {
    await action();
  } catch (error) {
    const failure = error as Failure;
    return { statusCode: failure.statusCode, code: failure.code };
  }

  throw new Error('Expected the Stripe gateway to fail closed');
}

function signPayload(
  payload: string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1_000),
): string {
  const signature = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${payload}`)
    .digest('hex');

  return `t=${timestampSeconds},v1=${signature}`;
}

function eventPayload(id: string, type: string, object: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({
    id,
    object: 'event',
    type,
    data: { object },
  });
}

function subscriptionObject(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    id: 'sub_1',
    object: 'subscription',
    customer: 'cus_1',
    status: 'active',
    metadata: { tenant_id: TENANT_ID, plan_code: 'growth' },
    cancel_at_period_end: false,
    items: {
      data: [
        {
          current_period_start: PERIOD_START_SECONDS,
          current_period_end: PERIOD_END_SECONDS,
          price: { metadata: { plan_code: 'growth' } },
        },
      ],
    },
    ...overrides,
  };
}

function invoiceObject(): Record<string, unknown> {
  return {
    id: 'in_1',
    object: 'invoice',
    customer: 'cus_1',
    status: 'open',
    number: 'INV-0001',
    currency: 'GBP',
    amount_due: 14_900,
    amount_paid: 0,
    period_start: PERIOD_START_SECONDS,
    period_end: PERIOD_END_SECONDS,
    hosted_invoice_url: 'https://invoice.stripe.com/i/in_1',
    invoice_pdf: null,
    parent: { subscription_details: { subscription: 'sub_1' } },
  };
}

function gateway(
  options: { secretKey?: string; webhookSecret?: string } = {
    secretKey: SECRET_KEY,
    webhookSecret: WEBHOOK_SECRET,
  },
): StripeBillingGateway {
  return new StripeBillingGateway(options);
}

describe('StripeBillingGateway configuration', () => {
  it('fails closed when the provider credentials are missing', async () => {
    const unconfigured = gateway({});

    expect(
      await captureFailure(() => unconfigured.parseWebhook(Buffer.from('{}'), 'signature')),
    ).toEqual({
      statusCode: 503,
      code: 'BILLING_NOT_CONFIGURED',
    });

    await expect(unconfigured.ensureCustomer(TENANT_ID)).rejects.toMatchObject({
      statusCode: 503,
      code: 'BILLING_NOT_CONFIGURED',
    });
    await expect(
      unconfigured.createCheckoutSession({
        tenantId: TENANT_ID,
        planCode: 'growth',
        customerId: 'cus_1',
        productName: 'Growth',
        unitAmountCents: 14_900,
        currency: 'gbp',
        successUrl: 'https://app.example.com/success',
        cancelUrl: 'https://app.example.com/cancel',
      }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'BILLING_NOT_CONFIGURED' });
  });

  it('refuses to verify a webhook when no signing secret is configured', async () => {
    const withoutSecret = gateway({ secretKey: SECRET_KEY });
    const payload = eventPayload('evt_1', 'customer.updated', { id: 'cus_1', object: 'customer' });

    expect(
      await captureFailure(() =>
        withoutSecret.parseWebhook(Buffer.from(payload), signPayload(payload, WEBHOOK_SECRET)),
      ),
    ).toEqual({ statusCode: 503, code: 'BILLING_WEBHOOK_NOT_CONFIGURED' });
  });
});

describe('StripeBillingGateway signature verification', () => {
  it('rejects a forged signature without reading the ledger', async () => {
    const payload = eventPayload('evt_1', 'customer.subscription.created', subscriptionObject());
    const forged = `t=${Math.floor(Date.now() / 1_000)},v1=${'0'.repeat(64)}`;

    expect(
      await captureFailure(() => gateway().parseWebhook(Buffer.from(payload), forged)),
    ).toEqual({
      statusCode: 400,
      code: 'INVALID_WEBHOOK_SIGNATURE',
    });
  });

  it('rejects a correctly signed but stale delivery outside the replay window', async () => {
    const payload = eventPayload('evt_1', 'customer.subscription.created', subscriptionObject());
    const staleTimestamp = Math.floor(Date.now() / 1_000) - 3_600;

    expect(
      await captureFailure(() =>
        gateway().parseWebhook(
          Buffer.from(payload),
          signPayload(payload, WEBHOOK_SECRET, staleTimestamp),
        ),
      ),
    ).toEqual({ statusCode: 400, code: 'INVALID_WEBHOOK_SIGNATURE' });
  });

  it('rejects a body that changed after the signature was computed', async () => {
    const payload = eventPayload('evt_1', 'customer.subscription.created', subscriptionObject());
    const header = signPayload(payload, WEBHOOK_SECRET);

    expect(
      await captureFailure(() => gateway().parseWebhook(Buffer.from(`${payload}\n`), header)),
    ).toEqual({ statusCode: 400, code: 'INVALID_WEBHOOK_SIGNATURE' });
  });
});

describe('StripeBillingGateway payload normalization', () => {
  it('normalizes a verified subscription event', async () => {
    const payload = eventPayload(
      'evt_sub_1',
      'customer.subscription.created',
      subscriptionObject(),
    );

    const event = await gateway().parseWebhook(
      Buffer.from(payload),
      signPayload(payload, WEBHOOK_SECRET),
    );

    expect(event).toEqual({
      kind: 'subscription',
      id: 'evt_sub_1',
      type: 'customer.subscription.created',
      subscription: {
        stripeSubscriptionId: 'sub_1',
        stripeCustomerId: 'cus_1',
        tenantId: TENANT_ID,
        planCode: 'growth',
        status: 'active',
        currentPeriodStart: new Date(PERIOD_START_SECONDS * 1_000),
        currentPeriodEnd: new Date(PERIOD_END_SECONDS * 1_000),
        cancelAtPeriodEnd: false,
      },
    });
  });

  it('maps every Stripe subscription status onto an entitlement-safe domain status', async () => {
    const cases = [
      ['active', 'active'],
      ['trialing', 'trialing'],
      ['past_due', 'past_due'],
      ['canceled', 'canceled'],
      ['incomplete', 'incomplete'],
      ['unpaid', 'unpaid'],
      ['incomplete_expired', 'canceled'],
      ['paused', 'incomplete'],
    ] as const;

    for (const [stripeStatus, expected] of cases) {
      const payload = eventPayload(
        'evt_status',
        'customer.subscription.updated',
        subscriptionObject({ status: stripeStatus }),
      );

      const event = await gateway().parseWebhook(
        Buffer.from(payload),
        signPayload(payload, WEBHOOK_SECRET),
      );

      expect(event, stripeStatus).toMatchObject({
        kind: 'subscription',
        subscription: { status: expected },
      });
    }
  });

  it('normalizes a verified invoice event', async () => {
    const payload = eventPayload('evt_inv_1', 'invoice.payment_failed', invoiceObject());

    const event = await gateway().parseWebhook(
      Buffer.from(payload),
      signPayload(payload, WEBHOOK_SECRET),
    );

    expect(event).toEqual({
      kind: 'invoice',
      id: 'evt_inv_1',
      type: 'invoice.payment_failed',
      invoice: {
        stripeInvoiceId: 'in_1',
        stripeCustomerId: 'cus_1',
        stripeSubscriptionId: 'sub_1',
        number: 'INV-0001',
        status: 'open',
        currency: 'gbp',
        amountDueCents: 14_900,
        amountPaidCents: 0,
        periodStart: new Date(PERIOD_START_SECONDS * 1_000),
        periodEnd: new Date(PERIOD_END_SECONDS * 1_000),
        hostedInvoiceUrl: 'https://invoice.stripe.com/i/in_1',
        invoicePdfUrl: null,
      },
    });
  });

  it('marks authenticated but unsupported events as ignored', async () => {
    const payload = eventPayload('evt_1', 'customer.updated', { id: 'cus_1', object: 'customer' });

    const event = await gateway().parseWebhook(
      Buffer.from(payload),
      signPayload(payload, WEBHOOK_SECRET),
    );

    expect(event).toEqual({ kind: 'ignored', id: 'evt_1', type: 'customer.updated' });
  });
});
