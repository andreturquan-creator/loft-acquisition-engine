/**
 * Public surface of the outreach bounded context.
 *
 * The composition root mounts the context through `createOutreachModule` and
 * supplies the tenant verification contract, discovery's contact lookup and the
 * provider credentials. No aggregate, repository, SQL, migration, provider
 * client or HTTP controller is exported.
 *
 * Cross-context integration is deliberately narrow:
 * - outreach imports only `src/modules/tenant/index.ts` (may this tenant act?)
 *   and `src/modules/discovery/index.ts` (contact details for a lead);
 * - it consumes `ai-engine.lead.scored` from `shared.outbox_events` and
 *   validates the payload against its own contract instead of importing the
 *   ai-engine module.
 */
export { createOutreachModule, OutreachModule } from './outreach.module.js';
export type {
  OutreachChannel,
  OutreachDispatchOptions,
  OutreachEmailProviderOptions,
  OutreachModuleOptions,
  OutreachProviderOptions,
  OutreachQuietHoursOptions,
  OutreachSmsProviderOptions,
  OutreachWhatsAppProviderOptions,
} from './outreach.module.js';
export type { ConsumerRunSummary } from './application/lead-scored-consumer.js';

export {
  INBOUND_EVENT_TYPES,
  LEAD_SCORED_EVENT_TYPE,
  OUTREACH_EVENT_TYPES,
  LeadScoredEventPayloadSchema,
  type LeadEnrolledEventPayload,
  type LeadScoredEventPayload,
  type MessageDeliveredEventPayload,
  type MessageFailedEventPayload,
  type MessageQueuedEventPayload,
  type MessageRepliedEventPayload,
  type MessageSentEventPayload,
  type OutreachEventType,
  type RecipientSuppressedEventPayload,
  type SequenceLifecycleEventPayload,
  type SequenceStepScheduledEventPayload,
} from './application/outreach-events.js';
