# Billing module

## Owns

- Subscription plan catalogue and plan codes
- Stripe customer and subscription mapping
- Invoice projection and dunning facts
- Webhook signature verification and idempotency
- Entitlements derived from subscription state

## Data

- Schema: `billing.*`
- Tables: `customers`, `subscriptions`, `invoices`, `webhook_events`
- Stripe is the external source of truth for payment state; local rows are a projection.
- `tenant_id` is a logical reference, not a cross-schema foreign key.

## Boundaries

- Public surface: `index.ts`
- May import: `src/shared/**`, external packages, and **only** `src/modules/tenant/index.ts`
  (the verification contract) from another module
- Must not import: tenant internals or tenant tables, another module's internals,
  `src/bootstrap/**`, `src/infrastructure/**`, `src/config/**`, or `process.env`
- Stripe settings and the tenant verification service are injected by the composition root.

## Public API

- `createBillingModule(context, options)` / `BillingModule` for the registry
- `BillingStripeOptions` for injected Stripe settings
- `BillingPlanCode`, `SubscriptionStatus`, `InvoiceStatus`
- `BillingEntitlementService`, `BillingEntitlement`, `BillingEntitlementReason` for feature
  gating by other contexts

Entities, repositories, Stripe gateway internals, DTOs and SQL stay private.

## Integration events

- `billing.subscription.changed`
- `billing.invoice.changed`
- `billing.payment.failed`

## Internal layout

- `domain/` — plan catalogue, subscription and invoice invariants
- `application/` — checkout, entitlement, invoice projection and webhook use cases
- `infrastructure/` — Stripe adapter and PostgreSQL repository
- `interface/http/` — plans, account, invoice, checkout and webhook routes

## Webhook requirement

The Express JSON parser captures `request.rawBody`. Stripe signature verification uses those
bytes, not a re-serialized object. `billing.webhook_events` claims an event before side effects
and records processed/ignored/failed state, so duplicate deliveries are safe and failed events
can be retried.

Checkout requires `STRIPE_CHECKOUT_SUCCESS_URL` and `STRIPE_CHECKOUT_CANCEL_URL`. In
production they are mandatory when billing is enabled; in development the endpoint returns
`503 BILLING_CHECKOUT_NOT_CONFIGURED` until they are set.
