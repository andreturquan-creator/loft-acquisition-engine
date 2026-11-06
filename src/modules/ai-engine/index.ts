/**
 * Public surface of the ai-engine bounded context.
 *
 * The composition root mounts the context through `createAiEngineModule` and
 * supplies the tenant verification contract plus discovery's lead lookup
 * contract. No aggregate, repository, SQL, migration or HTTP controller is
 * exported.
 *
 * Cross-context integration is one-way: the ai-engine imports only
 * `src/modules/tenant/index.ts` and `src/modules/discovery/index.ts`, and it
 * publishes scoring facts through `shared.outbox_events` for downstream
 * consumers such as outreach.
 */
export { createAiEngineModule, AiEngineModule } from './ai-engine.module.js';
export type { AiEngineConsumerOptions, AiEngineModuleOptions } from './ai-engine.module.js';
export type { LeadCapturedConsumerSummary } from './application/lead-captured-consumer.js';

export {
  AI_ENGINE_EVENT_TYPES,
  type AiEngineEventType,
  type LeadScoredEventPayload,
  type ScoringConfigurationUpdatedEventPayload,
} from './application/ai-engine-events.js';
