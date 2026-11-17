import type { LeadStatus, LeadWarmth } from '../domain/lead.js';

/**
 * Contact-bearing projection of a lead, exported for the one context that must
 * actually reach the homeowner: outreach.
 *
 * It is deliberately separate from `LeadLookup`, which is PII-free and used for
 * scoring decisions. Splitting the two contracts means the ai-engine cannot
 * accidentally obtain contact data just because it depends on discovery.
 */
export interface LeadContact {
  readonly leadId: string;
  readonly tenantId: string;
  readonly status: LeadStatus;
  readonly warmth: LeadWarmth;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly capturedAt: Date;
  /**
   * False for an unapproved public form submission. Outreach must not contact a
   * lead until a tenant member has cleared it.
   */
  readonly outreachApproved: boolean;
}

/**
 * Public read contract exported by `src/modules/discovery/index.ts`.
 *
 * The composition root injects it into the outreach module. Every call is
 * tenant-scoped, and the adapter returns `undefined` rather than another
 * tenant's lead when the id and tenant do not match.
 */
export interface LeadContactLookup {
  findLeadContact(tenantId: string, leadId: string): Promise<LeadContact | undefined>;
}
