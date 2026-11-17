/**
 * Public surface of the discovery bounded context.
 *
 * The composition root mounts the context through `createDiscoveryModule` and
 * supplies Facebook settings, the tenant directory and the tenant verification
 * contract. Other contexts consume leads asynchronously through the
 * `discovery.lead.captured` outbox event, or synchronously through the narrow
 * read facades exported here. No aggregate, repository, credential, SQL or HTTP
 * internal is exported.
 *
 * Discovery is allowed to import `src/modules/tenant/index.ts` (and nothing
 * deeper) because a webhook, a public enquiry or an ad-account mutation must
 * verify that the tenant may act before any provider call is made. Outreach
 * consumes the contact lookup facade; the ai-engine consumes the PII-free
 * `LeadLookup`; crm consumes the contact-bearing `CrmLeadDirectory` and the
 * campaign spend projection.
 */
export { createDiscoveryModule, DiscoveryModule } from './discovery.module.js';
export type { DiscoveryModuleOptions, FacebookIntegrationOptions } from './discovery.module.js';

export {
  DISCOVERY_EVENT_TYPES,
  type DiscoveryEventType,
  type FirstPartyLeadInput,
  type FirstPartyLeadResult,
  type LeadCapturedEventPayload,
  type MarketingCampaignSummary,
  type PublicCampaignView,
} from './application/discovery-service.js';

export type { LeadContact, LeadContactLookup } from './application/lead-contact-lookup.js';
export type { LeadLookup, LeadLookupResult } from './application/lead-lookup.js';
export type { CrmLeadDirectory, CrmLeadSummary } from './application/crm-lead-directory.js';
export type {
  CampaignPerformanceEntry,
  CampaignPerformanceLookup,
  CampaignPerformanceSnapshot,
} from './application/campaign-performance.js';
export type {
  LeadSource,
  LeadStatus,
  LeadTimeline,
  LeadWarmth,
  LoftType,
  SuitabilityStatus,
} from './domain/lead.js';
export { LEAD_TIMELINES, LOFT_TYPES, SUITABILITY_STATUSES } from './domain/lead.js';
