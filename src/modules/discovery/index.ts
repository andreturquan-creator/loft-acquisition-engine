/**
 * Public surface of the discovery bounded context.
 *
 * The composition root mounts the context through `createDiscoveryModule` and
 * supplies Facebook settings plus the tenant verification contract. Other
 * contexts consume leads asynchronously through the `discovery.lead.captured`
 * outbox event, so no aggregate, repository, credential, SQL or HTTP internal is
 * exported.
 *
 * Discovery is allowed to import `src/modules/tenant/index.ts` (and nothing
 * deeper) because a webhook or ad-account mutation must verify that the tenant
 * may act before any Facebook call is made. Outreach consumes the contact
 * lookup facade; the PII-free `LeadLookup` remains the ai-engine contract.
 */
export { createDiscoveryModule, DiscoveryModule } from './discovery.module.js';
export type { DiscoveryModuleOptions, FacebookIntegrationOptions } from './discovery.module.js';

export {
  DISCOVERY_EVENT_TYPES,
  type DiscoveryEventType,
  type LeadCapturedEventPayload,
} from './application/discovery-service.js';

export type { LeadContact, LeadContactLookup } from './application/lead-contact-lookup.js';
export type { LeadLookup, LeadLookupResult } from './application/lead-lookup.js';
export type { LeadStatus, LeadWarmth } from './domain/lead.js';
