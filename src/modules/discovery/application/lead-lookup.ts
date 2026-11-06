import type { LeadStatus } from '../domain/lead.js';

/**
 * Narrow, read-only projection of a lead that other bounded contexts may use.
 *
 * It deliberately excludes contact data, raw provider payloads, credentials and
 * campaign internals. Consumers receive just the facts needed to make a local
 * decision, which keeps discovery's aggregate and tables private.
 */
export interface LeadLookupResult {
  readonly leadId: string;
  readonly tenantId: string;
  readonly status: LeadStatus;
  readonly propertyType: string | null;
  readonly capturedAt: Date;
}

/**
 * Public read contract exported by `src/modules/discovery/index.ts`.
 *
 * The ai-engine grades a lead only after resolving it through this contract, so
 * it never reads `discovery.leads` directly and a cross-schema reference stays
 * logical rather than a foreign key.
 */
export interface LeadLookup {
  findLead(tenantId: string, leadId: string): Promise<LeadLookupResult | undefined>;
}
