import type { Invoice } from '../../domain/invoice.js';
import type { Subscription } from '../../domain/subscription.js';

export interface BillingCustomer {
  readonly tenantId: string;
  readonly stripeCustomerId: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface WebhookEventClaim {
  readonly stripeEventId: string;
  readonly eventType: string;
  readonly payload: unknown;
}

export type WebhookClaimResult = 'process' | 'duplicate';

/**
 * Billing persistence port. Implementations may only touch `billing.*` tables;
 * `tenant_id` is a logical reference, never a cross-schema foreign key.
 */
export interface BillingRepository {
  findCustomerByTenantId(tenantId: string): Promise<BillingCustomer | undefined>;
  findCustomerByStripeId(stripeCustomerId: string): Promise<BillingCustomer | undefined>;
  saveCustomer(customer: BillingCustomer): Promise<BillingCustomer>;

  findSubscriptionByTenantId(tenantId: string): Promise<Subscription | undefined>;
  findSubscriptionByStripeId(stripeSubscriptionId: string): Promise<Subscription | undefined>;
  saveSubscription(subscription: Subscription): Promise<Subscription>;

  findInvoicesByTenantId(tenantId: string, limit: number): Promise<readonly Invoice[]>;
  saveInvoice(invoice: Invoice): Promise<Invoice>;

  /**
   * Claims an event for processing. A row is returned when the event is new or
   * when a previous attempt failed; processed/ignored/in-flight events return
   * `duplicate` so handlers are effectively once-only.
   */
  claimWebhookEvent(event: WebhookEventClaim): Promise<WebhookClaimResult>;
  markWebhookEventProcessed(stripeEventId: string): Promise<void>;
  markWebhookEventIgnored(stripeEventId: string): Promise<void>;
  markWebhookEventFailed(stripeEventId: string, errorMessage: string): Promise<void>;
}
