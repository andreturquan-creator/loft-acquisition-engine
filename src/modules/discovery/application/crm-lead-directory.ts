import type { LeadSource, LeadStatus, LeadTimeline, LeadWarmth, LoftType } from '../domain/lead.js';

/**
 * Lead projection consumed by the CRM bounded context.
 *
 * It is deliberately distinct from `LeadLookup` (PII-free, for scoring) and
 * `LeadContactLookup` (contact-only, for outreach): the CRM needs the contact
 * details *and* the qualification inputs to render a pipeline and a deal, but
 * it never sees raw provider payloads, credentials or campaign spend.
 */
export interface CrmLeadSummary {
  readonly leadId: string;
  readonly tenantId: string;
  readonly source: LeadSource;
  readonly campaignId: string | null;
  readonly campaignKey: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly loftType: LoftType | null;
  readonly timeline: LeadTimeline | null;
  readonly budgetCents: number | null;
  readonly bedrooms: number | null;
  readonly status: LeadStatus;
  readonly warmth: LeadWarmth;
  readonly capturedAt: Date;
  readonly redactedAt: Date | null;
}

/**
 * Public read contract exported by `src/modules/discovery/index.ts`.
 *
 * Every call is tenant-scoped. A mismatched tenant returns `undefined` rather
 * than another client's lead, which is what makes cross-tenant access
 * impossible through the CRM facade.
 */
export interface CrmLeadDirectory {
  listCrmLeads(tenantId: string, limit: number): Promise<readonly CrmLeadSummary[]>;
  findCrmLead(tenantId: string, leadId: string): Promise<CrmLeadSummary | undefined>;
}
