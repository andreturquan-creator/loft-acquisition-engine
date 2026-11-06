import { Router } from 'express';
import { z } from 'zod';
import {
  AppError,
  PERMISSIONS,
  authenticatedTenantId,
  permitAllGuards,
  type RequestAuthorizationGuards,
} from '../../../../shared/index.js';
import type {
  BillingService,
  InvoiceSummary,
  SubscriptionSummary,
  TenantBillingSummary,
} from '../../application/billing-service.js';

const CheckoutBody = z.object({
  planCode: z.string().min(1).max(64),
});

const InvoiceQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function serializeSubscription(subscription: SubscriptionSummary): Record<string, unknown> {
  return {
    stripeSubscriptionId: subscription.stripeSubscriptionId,
    planCode: subscription.planCode,
    status: subscription.status,
    currentPeriodStart: subscription.currentPeriodStart?.toISOString() ?? null,
    currentPeriodEnd: subscription.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  };
}

function serializeInvoice(invoice: InvoiceSummary): Record<string, unknown> {
  return {
    id: invoice.id,
    number: invoice.number,
    status: invoice.status,
    currency: invoice.currency,
    amountDueCents: invoice.amountDueCents,
    amountPaidCents: invoice.amountPaidCents,
    periodStart: invoice.periodStart?.toISOString() ?? null,
    periodEnd: invoice.periodEnd?.toISOString() ?? null,
    hostedInvoiceUrl: invoice.hostedInvoiceUrl,
    invoicePdfUrl: invoice.invoicePdfUrl,
    createdAt: invoice.createdAt.toISOString(),
  };
}

function serializeTenantBilling(summary: TenantBillingSummary): Record<string, unknown> {
  return {
    tenantId: summary.tenantId,
    tenant: {
      tenantId: summary.tenant.tenantId,
      status: summary.tenant.status,
      checkedAt: summary.tenant.checkedAt.toISOString(),
      ...(summary.tenant.tenantStatus === undefined
        ? {}
        : { tenantStatus: summary.tenant.tenantStatus }),
    },
    subscription:
      summary.subscription === null ? null : serializeSubscription(summary.subscription),
    entitlement: summary.entitlement,
  };
}

/**
 * Billing HTTP adapter.
 *
 * Tenant ids come from the authenticated principal. Reading billing data needs
 * `billing:read`; starting a checkout additionally needs `billing:manage`, which
 * operators do not hold. Stripe webhooks stay public because they are
 * authenticated by their signature over the raw body.
 */
export function createBillingRouter(
  service: BillingService,
  guards: RequestAuthorizationGuards = permitAllGuards,
): Router {
  const router = Router();

  router.get('/status', (_request, response) => {
    response.status(200).json({
      module: 'billing',
      status: 'loaded',
    });
  });

  router.get('/plans', guards.authorize(PERMISSIONS.billingRead), (_request, response) => {
    response.status(200).json({ plans: service.listPlans() });
  });

  router.post('/webhook', async (request, response) => {
    const signature = request.header('stripe-signature');
    if (signature === undefined) {
      throw new AppError('Missing Stripe signature header', {
        statusCode: 400,
        code: 'MISSING_WEBHOOK_SIGNATURE',
      });
    }

    const payload = request.rawBody;
    if (payload === undefined) {
      throw new AppError('Missing raw webhook payload', {
        statusCode: 400,
        code: 'MISSING_WEBHOOK_BODY',
      });
    }

    const result = await service.processWebhook(payload, signature);
    response.status(200).json({ received: true, status: result.status });
  });

  router.get(
    '/tenants/:tenantId',
    guards.authorize(PERMISSIONS.billingRead),
    async (request, response) => {
      const summary = await service.getTenantBilling(authenticatedTenantId(request));
      response.status(200).json(serializeTenantBilling(summary));
    },
  );

  router.get(
    '/tenants/:tenantId/entitlement',
    guards.authorize(PERMISSIONS.billingRead),
    async (request, response) => {
      const entitlement = await service.getEntitlement(authenticatedTenantId(request));
      response.status(200).json(entitlement);
    },
  );

  router.get(
    '/tenants/:tenantId/invoices',
    guards.authorize(PERMISSIONS.billingRead),
    async (request, response) => {
      const tenantId = authenticatedTenantId(request);
      const query = InvoiceQuery.parse(request.query);
      const invoices = await service.listInvoices(tenantId, query.limit);
      response.status(200).json({ invoices: invoices.map(serializeInvoice) });
    },
  );

  router.post(
    '/tenants/:tenantId/checkout',
    guards.authorize(PERMISSIONS.billingManage),
    async (request, response) => {
      const tenantId = authenticatedTenantId(request);
      const body = CheckoutBody.parse(request.body as unknown);
      const session = await service.startCheckout(tenantId, body.planCode);

      response.status(201).json({
        sessionId: session.id,
        url: session.url,
        planCode: session.planCode,
      });
    },
  );

  return router;
}
