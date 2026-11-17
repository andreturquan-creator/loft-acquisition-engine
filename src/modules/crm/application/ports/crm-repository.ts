import type { Appointment } from '../../domain/appointment.js';
import type { Deal } from '../../domain/deal.js';
import type { LeadPipeline, PipelineStage } from '../../domain/pipeline.js';
import type { Quotation } from '../../domain/quotation.js';

export interface StageEventRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly fromStage: PipelineStage | null;
  readonly toStage: PipelineStage;
  readonly actorUserId: string;
  readonly note: string | null;
  readonly occurredAt: Date;
}

/**
 * Persistence port owned by the CRM application layer.
 *
 * Every read and write is keyed by tenant id first. There is no method that
 * accepts a lead, appointment, quotation or deal id without a tenant id, which
 * makes cross-tenant access a wiring error rather than a missing filter.
 */
export interface CrmRepository {
  /** Inserts any pipeline rows that do not exist yet; never overwrites a stage. */
  ensurePipelines(pipelines: readonly LeadPipeline[]): Promise<void>;

  listPipelines(tenantId: string, limit: number): Promise<readonly LeadPipeline[]>;
  listPipelinesSince(
    tenantId: string,
    since: Date,
    limit: number,
  ): Promise<readonly LeadPipeline[]>;
  findPipeline(tenantId: string, leadId: string): Promise<LeadPipeline | undefined>;
  savePipeline(pipeline: LeadPipeline): Promise<LeadPipeline>;
  recordStageEvent(event: StageEventRecord): Promise<void>;
  listStageEvents(
    tenantId: string,
    leadId: string,
    limit: number,
  ): Promise<readonly StageEventRecord[]>;

  saveAppointment(appointment: Appointment): Promise<Appointment>;
  findAppointment(tenantId: string, appointmentId: string): Promise<Appointment | undefined>;
  listAppointments(tenantId: string, limit: number): Promise<readonly Appointment[]>;
  listAppointmentsForLead(
    tenantId: string,
    leadId: string,
    limit: number,
  ): Promise<readonly Appointment[]>;
  listAppointmentsSince(
    tenantId: string,
    since: Date,
    limit: number,
  ): Promise<readonly Appointment[]>;

  saveQuotation(quotation: Quotation): Promise<Quotation>;
  findQuotation(tenantId: string, quotationId: string): Promise<Quotation | undefined>;
  listQuotations(tenantId: string, limit: number): Promise<readonly Quotation[]>;
  listQuotationsForLead(
    tenantId: string,
    leadId: string,
    limit: number,
  ): Promise<readonly Quotation[]>;
  listQuotationsSince(tenantId: string, since: Date, limit: number): Promise<readonly Quotation[]>;

  saveDeal(deal: Deal): Promise<Deal>;
  findDeal(tenantId: string, dealId: string): Promise<Deal | undefined>;
  findDealByLead(tenantId: string, leadId: string): Promise<Deal | undefined>;
  listDeals(tenantId: string, limit: number): Promise<readonly Deal[]>;
}
