/**
 * Public surface of the billing bounded context.
 *
 * The composition root mounts the context through `createBillingModule` and
 * supplies Stripe settings plus the tenant verification contract. Other
 * contexts may depend on the read-only entitlement contract; subscription
 * administration, invoices, repositories, SQL and HTTP internals stay private.
 *
 * Billing is allowed to import `src/modules/tenant/index.ts` (and nothing
 * deeper) because tenant eligibility is an explicit, synchronous requirement of
 * checkout and entitlement checks.
 */
export { createBillingModule, BillingModule } from './billing.module.js';
export type { BillingModuleOptions, BillingStripeOptions } from './billing.module.js';

export type { BillingPlanCode } from './domain/billing-plan.js';
export type { InvoiceStatus } from './domain/invoice.js';
export type { SubscriptionStatus } from './domain/subscription.js';
export type {
  BillingEntitlement,
  BillingEntitlementReason,
  BillingEntitlementService,
} from './application/billing-service.js';
