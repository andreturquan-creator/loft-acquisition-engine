/**
 * Public surface of the CRM bounded context.
 *
 * The composition root mounts the context through `createCrmModule` and injects
 * the tenant verification facade, the discovery lead projection and the
 * campaign spend projection. Aggregates, repositories, SQL and HTTP internals
 * stay private.
 */
export { createCrmModule, CrmModule } from './crm.module.js';
export type { CrmModuleOptions } from './crm.module.js';

export {
  CRM_EVENT_TYPES,
  DefaultCrmService,
  type AppointmentView,
  type CrmLeadDetailView,
  type CrmLeadView,
  type CrmService,
  type DashboardCampaignRow,
  type DashboardSourceRow,
  type DashboardTotals,
  type DashboardView,
  type DealView,
  type PipelineView,
  type QuotationView,
} from './application/crm-service.js';

export type { CrmLeadSource, PipelineStage } from './domain/pipeline.js';
export { PIPELINE_STAGES, PIPELINE_STAGE_LABELS } from './domain/pipeline.js';
