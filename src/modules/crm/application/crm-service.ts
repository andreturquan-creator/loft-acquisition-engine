import { randomUUID } from 'node:crypto';
import {
  AppError,
  type AuditLogger,
  type DomainEvent,
  type EventBus,
  type Logger,
} from '../../../shared/index.js';
import type {
  CampaignPerformanceLookup,
  CrmLeadDirectory,
  CrmLeadSummary,
} from '../../discovery/index.js';
import type { TenantVerificationService } from '../../tenant/index.js';
import {
  Appointment,
  type AppointmentKind,
  type AppointmentStatus,
} from '../domain/appointment.js';
import { Deal, type DealStatus } from '../domain/deal.js';
import {
  LEAD_SOURCES,
  OPEN_PIPELINE_STAGES,
  PIPELINE_STAGE_LABELS,
  PIPELINE_STAGES,
  LeadPipeline,
  type CrmLeadSource,
  type PipelineStage,
} from '../domain/pipeline.js';
import { Quotation, type QuotationStatus } from '../domain/quotation.js';
import type { CrmRepository, StageEventRecord } from './ports/crm-repository.js';

export interface CrmLeadView {
  readonly leadId: string;
  readonly tenantId: string;
  readonly source: CrmLeadSource;
  readonly campaignId: string | null;
  readonly campaignKey: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly loftType: string | null;
  readonly timeline: string | null;
  readonly budgetCents: number | null;
  readonly bedrooms: number | null;
  readonly leadStatus: string;
  readonly warmth: string;
  readonly capturedAt: Date;
  readonly redactedAt: Date | null;
  readonly stage: PipelineStage;
  readonly stageChangedAt: Date;
}

export interface PipelineStageGroup {
  readonly stage: PipelineStage;
  readonly label: string;
  readonly count: number;
  readonly leads: readonly CrmLeadView[];
}

export interface PipelineView {
  readonly tenantId: string;
  readonly generatedAt: Date;
  readonly stages: readonly PipelineStageGroup[];
  readonly totals: {
    readonly leads: number;
    readonly open: number;
    readonly won: number;
    readonly lost: number;
  };
}

export interface StageEventView {
  readonly id: string;
  readonly fromStage: PipelineStage | null;
  readonly toStage: PipelineStage;
  readonly actorUserId: string;
  readonly note: string | null;
  readonly occurredAt: Date;
}

export interface AppointmentView {
  readonly id: string;
  readonly leadId: string;
  readonly kind: AppointmentKind;
  readonly status: AppointmentStatus;
  readonly scheduledFor: Date;
  readonly durationMinutes: number;
  readonly location: string | null;
  readonly notes: string | null;
  readonly assignedUserId: string | null;
  readonly completedAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly cancellationReason: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface QuotationView {
  readonly id: string;
  readonly leadId: string;
  readonly reference: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: QuotationStatus;
  readonly validUntil: Date | null;
  readonly notes: string | null;
  readonly sentAt: Date | null;
  readonly acceptedAt: Date | null;
  readonly declinedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DealView {
  readonly id: string;
  readonly leadId: string;
  readonly quotationId: string | null;
  readonly valueCents: number;
  readonly currency: string;
  readonly status: DealStatus;
  readonly expectedCloseDate: Date | null;
  readonly lossReason: string | null;
  readonly wonAt: Date | null;
  readonly lostAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CrmLeadDetailView {
  readonly lead: CrmLeadView;
  readonly stageHistory: readonly StageEventView[];
  readonly appointments: readonly AppointmentView[];
  readonly quotations: readonly QuotationView[];
  readonly deal: DealView | null;
}

export interface CreateAppointmentRequest {
  readonly leadId: string;
  readonly kind?: string;
  readonly scheduledFor: Date;
  readonly durationMinutes?: number;
  readonly location?: string | null;
  readonly notes?: string | null;
  readonly assignedUserId?: string | null;
}

export type AppointmentAction = 'complete' | 'cancel' | 'no_show' | 'reschedule';

export interface UpdateAppointmentRequest {
  readonly action: AppointmentAction;
  readonly scheduledFor?: Date;
  readonly durationMinutes?: number;
  readonly cancellationReason?: string | null;
}

export interface CreateQuotationRequest {
  readonly leadId: string;
  readonly reference?: string;
  readonly amountCents: number;
  readonly validUntil?: Date | null;
  readonly notes?: string | null;
}

export type QuotationAction = 'send' | 'accept' | 'decline' | 'expire';

export interface UpdateQuotationRequest {
  readonly action: QuotationAction;
}

export interface QuotationMutationResult {
  readonly quotation: QuotationView;
  /** Present when acceptance created the commercial deal. */
  readonly deal: DealView | null;
}

export interface CreateDealRequest {
  readonly leadId: string;
  readonly quotationId?: string | null;
  readonly valueCents?: number;
  readonly expectedCloseDate?: Date | null;
}

export type DealAction = 'win' | 'lose';

export interface UpdateDealRequest {
  readonly action: DealAction;
  readonly lossReason?: string | null;
}

export interface DashboardFunnelRow {
  readonly stage: PipelineStage;
  readonly label: string;
  readonly count: number;
}

export interface DashboardTotals {
  readonly leads: number;
  readonly qualifiedLeads: number;
  readonly appointments: number;
  readonly appointmentsCompleted: number;
  readonly quotations: number;
  readonly quotationsAccepted: number;
  readonly openDeals: number;
  readonly wonDeals: number;
  readonly lostDeals: number;
  readonly pipelineValueCents: number;
  readonly wonValueCents: number;
  readonly totalSpendCents: number;
  /**
   * Provider spend is a lifetime snapshot from the ad cache, not a dated series,
   * so `costPerLeadCents` and `costPerAcquisitionCents` are lifetime figures.
   * Period metrics (leads, wins, revenue) are windowed. This field exists so the
   * UI cannot present the two as if they shared a period.
   */
  readonly spendBasis: 'lifetime';
  /** Percentage 0-100, rounded to one decimal place. */
  readonly conversionRate: number;
  readonly averageDealValueCents: number;
  readonly costPerLeadCents: number | null;
  readonly costPerAcquisitionCents: number | null;
}

export interface DashboardSourceRow {
  readonly source: CrmLeadSource;
  readonly leads: number;
  readonly wonDeals: number;
  readonly wonValueCents: number;
  readonly spendCents: number;
  readonly costPerLeadCents: number | null;
  readonly costPerAcquisitionCents: number | null;
}

export interface DashboardCampaignRow {
  readonly key: string;
  readonly name: string;
  readonly channel: string;
  readonly leads: number;
  readonly wonDeals: number;
  readonly wonValueCents: number;
  readonly spendCents: number;
  readonly costPerLeadCents: number | null;
  readonly costPerAcquisitionCents: number | null;
}

export interface DashboardView {
  readonly tenantId: string;
  readonly windowDays: number;
  readonly generatedAt: Date;
  readonly funnel: readonly DashboardFunnelRow[];
  readonly totals: DashboardTotals;
  readonly sources: readonly DashboardSourceRow[];
  readonly campaigns: readonly DashboardCampaignRow[];
  readonly appointments: {
    readonly scheduled: number;
    readonly completed: number;
    readonly cancelled: number;
    readonly noShow: number;
    readonly upcoming: number;
  };
  readonly quotations: {
    readonly draft: number;
    readonly sent: number;
    readonly accepted: number;
    readonly declined: number;
    readonly expired: number;
    readonly totalValueCents: number;
    readonly acceptedValueCents: number;
  };
}

export const CRM_EVENT_TYPES = {
  stageChanged: 'crm.lead.stage_changed',
  appointmentCreated: 'crm.appointment.created',
  appointmentUpdated: 'crm.appointment.updated',
  quotationCreated: 'crm.quotation.created',
  quotationUpdated: 'crm.quotation.updated',
  dealCreated: 'crm.deal.created',
  dealUpdated: 'crm.deal.updated',
} as const;

export type CrmEventType = (typeof CRM_EVENT_TYPES)[keyof typeof CRM_EVENT_TYPES];

export interface CrmService {
  getPipeline(tenantId: string, limit?: number): Promise<PipelineView>;
  getLeadDetail(tenantId: string, leadId: string): Promise<CrmLeadDetailView>;
  transitionStage(
    tenantId: string,
    leadId: string,
    toStage: PipelineStage,
    actorUserId: string,
    note?: string,
  ): Promise<CrmLeadView>;

  listAppointments(tenantId: string, limit?: number): Promise<readonly AppointmentView[]>;
  createAppointment(
    tenantId: string,
    input: CreateAppointmentRequest,
    actorUserId: string,
  ): Promise<AppointmentView>;
  updateAppointment(
    tenantId: string,
    appointmentId: string,
    input: UpdateAppointmentRequest,
    actorUserId: string,
  ): Promise<AppointmentView>;

  listQuotations(tenantId: string, limit?: number): Promise<readonly QuotationView[]>;
  createQuotation(
    tenantId: string,
    input: CreateQuotationRequest,
    actorUserId: string,
  ): Promise<QuotationMutationResult>;
  updateQuotation(
    tenantId: string,
    quotationId: string,
    input: UpdateQuotationRequest,
    actorUserId: string,
  ): Promise<QuotationMutationResult>;

  listDeals(tenantId: string, limit?: number): Promise<readonly DealView[]>;
  createDeal(tenantId: string, input: CreateDealRequest, actorUserId: string): Promise<DealView>;
  updateDeal(
    tenantId: string,
    dealId: string,
    input: UpdateDealRequest,
    actorUserId: string,
  ): Promise<DealView>;

  getDashboard(tenantId: string, windowDays?: number): Promise<DashboardView>;
}

const MAX_LIST_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 100;
const MAX_DASHBOARD_WINDOW_DAYS = 365;
const DASHBOARD_ROW_LIMIT = 5_000;
const QUALIFIED_STAGES: readonly PipelineStage[] = [
  'qualified',
  'appointment_booked',
  'quoted',
  'won',
];

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new AppError(`Limit must be between 1 and ${MAX_LIST_LIMIT}`, {
      statusCode: 400,
      code: 'INVALID_LIST_LIMIT',
      details: { field: 'limit' },
    });
  }
  return limit;
}

function normalizeWindowDays(value: number | undefined): number {
  if (value === undefined) {
    return 30;
  }
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_DASHBOARD_WINDOW_DAYS) {
    throw new AppError(`windowDays must be between 1 and ${MAX_DASHBOARD_WINDOW_DAYS}`, {
      statusCode: 400,
      code: 'INVALID_WINDOW',
      details: { field: 'windowDays' },
    });
  }
  return value;
}

function percentage(numerator: number, denominator: number): number {
  if (denominator === 0) {
    return 0;
  }
  return Math.round((numerator / denominator) * 1_000) / 10;
}

function perUnit(totalCents: number, units: number): number | null {
  // Zero spend is "not measured", not "free": reporting £0 CPL would flatter an
  // organic-only month and hide the fact that no acquisition cost was tracked.
  return units === 0 || totalCents === 0 ? null : Math.round(totalCents / units);
}

function toLeadView(lead: CrmLeadSummary, pipeline: LeadPipeline): CrmLeadView {
  return {
    leadId: lead.leadId,
    tenantId: lead.tenantId,
    source: pipeline.source,
    campaignId: pipeline.campaignId,
    campaignKey: pipeline.campaignKey,
    fullName: lead.fullName,
    email: lead.email,
    phone: lead.phone,
    postcode: lead.postcode,
    propertyType: lead.propertyType,
    loftType: lead.loftType,
    timeline: lead.timeline,
    budgetCents: lead.budgetCents,
    bedrooms: lead.bedrooms,
    leadStatus: lead.status,
    warmth: lead.warmth,
    capturedAt: lead.capturedAt,
    redactedAt: lead.redactedAt,
    stage: pipeline.stage,
    stageChangedAt: pipeline.stageChangedAt,
  };
}

function toAppointmentView(appointment: Appointment): AppointmentView {
  return {
    id: appointment.id,
    leadId: appointment.leadId,
    kind: appointment.kind,
    status: appointment.status,
    scheduledFor: appointment.scheduledFor,
    durationMinutes: appointment.durationMinutes,
    location: appointment.location,
    notes: appointment.notes,
    assignedUserId: appointment.assignedUserId,
    completedAt: appointment.completedAt,
    cancelledAt: appointment.cancelledAt,
    cancellationReason: appointment.cancellationReason,
    createdAt: appointment.createdAt,
    updatedAt: appointment.updatedAt,
  };
}

function toQuotationView(quotation: Quotation): QuotationView {
  return {
    id: quotation.id,
    leadId: quotation.leadId,
    reference: quotation.reference,
    amountCents: quotation.amountCents,
    currency: quotation.currency,
    status: quotation.status,
    validUntil: quotation.validUntil,
    notes: quotation.notes,
    sentAt: quotation.sentAt,
    acceptedAt: quotation.acceptedAt,
    declinedAt: quotation.declinedAt,
    createdAt: quotation.createdAt,
    updatedAt: quotation.updatedAt,
  };
}

function toDealView(deal: Deal): DealView {
  return {
    id: deal.id,
    leadId: deal.leadId,
    quotationId: deal.quotationId,
    valueCents: deal.valueCents,
    currency: deal.currency,
    status: deal.status,
    expectedCloseDate: deal.expectedCloseDate,
    lossReason: deal.lossReason,
    wonAt: deal.wonAt,
    lostAt: deal.lostAt,
    createdAt: deal.createdAt,
    updatedAt: deal.updatedAt,
  };
}

function toStageEventView(event: StageEventRecord): StageEventView {
  return {
    id: event.id,
    fromStage: event.fromStage,
    toStage: event.toStage,
    actorUserId: event.actorUserId,
    note: event.note,
    occurredAt: event.occurredAt,
  };
}

function generatedQuotationReference(now: Date): string {
  const date = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(
    now.getUTCDate(),
  ).padStart(2, '0')}`;
  return `Q-${date}-${randomUUID().slice(0, 4).toUpperCase()}`;
}

/**
 * CRM use cases.
 *
 * The service owns the commercial journey. It reads leads only through the
 * discovery facade and verifies tenants only through the tenant facade, so it
 * cannot reach into another context's schema. Every write is tenant-scoped and
 * audited.
 */
export class DefaultCrmService implements CrmService {
  private readonly now: () => Date;

  constructor(
    private readonly repository: CrmRepository,
    private readonly leadDirectory: CrmLeadDirectory,
    private readonly campaignPerformance: CampaignPerformanceLookup,
    private readonly tenantVerification: TenantVerificationService,
    private readonly eventBus: EventBus,
    private readonly logger: Logger,
    private readonly audit?: AuditLogger,
    now?: () => Date,
  ) {
    this.now = now ?? (() => new Date());
  }

  async getPipeline(tenantId: string, limit?: number): Promise<PipelineView> {
    await this.requireActiveTenant(tenantId);
    const normalized = normalizeLimit(limit);
    const leads = await this.leadDirectory.listCrmLeads(tenantId, normalized);
    const pipelines = await this.ensureProjectedPipelines(tenantId, leads, normalized);
    const leadById = new Map(leads.map((lead) => [lead.leadId, lead] as const));

    const views: CrmLeadView[] = [];
    for (const pipeline of pipelines) {
      const lead = leadById.get(pipeline.leadId);
      if (lead !== undefined) {
        views.push(toLeadView(lead, pipeline));
      }
    }

    const stages: PipelineStageGroup[] = PIPELINE_STAGES.map((stage) => {
      const stageLeads = views.filter((lead) => lead.stage === stage);
      return {
        stage,
        label: PIPELINE_STAGE_LABELS[stage],
        count: stageLeads.length,
        leads: stageLeads,
      };
    });

    return {
      tenantId,
      generatedAt: this.now(),
      stages,
      totals: {
        leads: views.length,
        open: views.filter((lead) => OPEN_PIPELINE_STAGES.includes(lead.stage)).length,
        won: views.filter((lead) => lead.stage === 'won').length,
        lost: views.filter((lead) => lead.stage === 'lost').length,
      },
    };
  }

  async getLeadDetail(tenantId: string, leadId: string): Promise<CrmLeadDetailView> {
    await this.requireActiveTenant(tenantId);
    const lead = await this.requireLead(tenantId, leadId);
    const pipeline = await this.ensurePipeline(lead);
    const [history, appointments, quotations, deal] = await Promise.all([
      this.repository.listStageEvents(tenantId, leadId, 50),
      this.repository.listAppointmentsForLead(tenantId, leadId, 50),
      this.repository.listQuotationsForLead(tenantId, leadId, 50),
      this.repository.findDealByLead(tenantId, leadId),
    ]);

    return {
      lead: toLeadView(lead, pipeline),
      stageHistory: history.map(toStageEventView),
      appointments: appointments.map(toAppointmentView),
      quotations: quotations.map(toQuotationView),
      deal: deal === undefined ? null : toDealView(deal),
    };
  }

  async transitionStage(
    tenantId: string,
    leadId: string,
    toStage: PipelineStage,
    actorUserId: string,
    note?: string,
  ): Promise<CrmLeadView> {
    await this.requireActiveTenant(tenantId);
    const lead = await this.requireLead(tenantId, leadId);
    const pipeline = await this.ensurePipeline(lead);
    const now = this.now();
    const next = pipeline.transition(toStage, now);

    if (next !== pipeline) {
      await this.saveStageChange(next, pipeline.stage, actorUserId, note ?? null, now);
    }

    return toLeadView(lead, next);
  }

  async listAppointments(tenantId: string, limit?: number): Promise<readonly AppointmentView[]> {
    await this.requireActiveTenant(tenantId);
    const appointments = await this.repository.listAppointments(tenantId, normalizeLimit(limit));
    return appointments.map(toAppointmentView);
  }

  async createAppointment(
    tenantId: string,
    input: CreateAppointmentRequest,
    actorUserId: string,
  ): Promise<AppointmentView> {
    await this.requireActiveTenant(tenantId);
    const lead = await this.requireLead(tenantId, input.leadId);
    const pipeline = await this.ensurePipeline(lead);
    const now = this.now();

    const appointment = Appointment.create({
      id: randomUUID(),
      tenantId,
      leadId: lead.leadId,
      scheduledFor: input.scheduledFor,
      createdBy: actorUserId,
      now,
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      ...(input.durationMinutes === undefined ? {} : { durationMinutes: input.durationMinutes }),
      ...(input.location === undefined ? {} : { location: input.location }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
      ...(input.assignedUserId === undefined ? {} : { assignedUserId: input.assignedUserId }),
    });

    const saved = await this.repository.saveAppointment(appointment);
    await this.tryAdvanceStage(
      pipeline,
      'appointment_booked',
      actorUserId,
      'Appointment booked',
      now,
    );
    await this.audit?.record({
      tenantId,
      actorUserId,
      action: CRM_EVENT_TYPES.appointmentCreated,
      resourceType: 'appointment',
      resourceId: saved.id,
      metadata: { leadId: lead.leadId, kind: saved.kind, status: saved.status },
      occurredAt: now,
    });
    await this.publish(CRM_EVENT_TYPES.appointmentCreated, tenantId, {
      tenantId,
      appointmentId: saved.id,
      leadId: lead.leadId,
      kind: saved.kind,
      scheduledFor: saved.scheduledFor.toISOString(),
    });
    this.logger.info(
      { tenantId, appointmentId: saved.id, leadId: lead.leadId, kind: saved.kind },
      'appointment created',
    );

    return toAppointmentView(saved);
  }

  async updateAppointment(
    tenantId: string,
    appointmentId: string,
    input: UpdateAppointmentRequest,
    actorUserId: string,
  ): Promise<AppointmentView> {
    await this.requireActiveTenant(tenantId);
    const appointment = await this.repository.findAppointment(tenantId, appointmentId);
    if (appointment === undefined) {
      throw new AppError('Appointment not found', {
        statusCode: 404,
        code: 'APPOINTMENT_NOT_FOUND',
      });
    }

    const now = this.now();
    let updated: Appointment;
    switch (input.action) {
      case 'complete':
        updated = appointment.complete(now);
        break;
      case 'cancel':
        updated = appointment.cancel(input.cancellationReason ?? null, now);
        break;
      case 'no_show':
        updated = appointment.markNoShow(now);
        break;
      case 'reschedule': {
        if (input.scheduledFor === undefined) {
          throw new AppError('scheduledFor is required to reschedule', {
            statusCode: 400,
            code: 'INVALID_APPOINTMENT',
            details: { field: 'scheduledFor' },
          });
        }
        updated = appointment.reschedule(input.scheduledFor, input.durationMinutes, now);
        break;
      }
    }

    const saved = await this.repository.saveAppointment(updated);
    await this.audit?.record({
      tenantId,
      actorUserId,
      action: CRM_EVENT_TYPES.appointmentUpdated,
      resourceType: 'appointment',
      resourceId: saved.id,
      metadata: { leadId: saved.leadId, action: input.action, status: saved.status },
      occurredAt: now,
    });
    await this.publish(CRM_EVENT_TYPES.appointmentUpdated, tenantId, {
      tenantId,
      appointmentId: saved.id,
      leadId: saved.leadId,
      status: saved.status,
    });

    return toAppointmentView(saved);
  }

  async listQuotations(tenantId: string, limit?: number): Promise<readonly QuotationView[]> {
    await this.requireActiveTenant(tenantId);
    const quotations = await this.repository.listQuotations(tenantId, normalizeLimit(limit));
    return quotations.map(toQuotationView);
  }

  async createQuotation(
    tenantId: string,
    input: CreateQuotationRequest,
    actorUserId: string,
  ): Promise<QuotationMutationResult> {
    await this.requireActiveTenant(tenantId);
    const lead = await this.requireLead(tenantId, input.leadId);
    const pipeline = await this.ensurePipeline(lead);
    const now = this.now();

    const quotation = Quotation.create({
      id: randomUUID(),
      tenantId,
      leadId: lead.leadId,
      reference: input.reference ?? generatedQuotationReference(now),
      amountCents: input.amountCents,
      createdBy: actorUserId,
      now,
      ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
    });

    const saved = await this.repository.saveQuotation(quotation);
    await this.tryAdvanceStage(pipeline, 'quoted', actorUserId, 'Quotation prepared', now);
    await this.audit?.record({
      tenantId,
      actorUserId,
      action: CRM_EVENT_TYPES.quotationCreated,
      resourceType: 'quotation',
      resourceId: saved.id,
      metadata: {
        leadId: lead.leadId,
        reference: saved.reference,
        amountCents: saved.amountCents,
      },
      occurredAt: now,
    });
    await this.publish(CRM_EVENT_TYPES.quotationCreated, tenantId, {
      tenantId,
      quotationId: saved.id,
      leadId: lead.leadId,
      amountCents: saved.amountCents,
    });

    return { quotation: toQuotationView(saved), deal: null };
  }

  async updateQuotation(
    tenantId: string,
    quotationId: string,
    input: UpdateQuotationRequest,
    actorUserId: string,
  ): Promise<QuotationMutationResult> {
    await this.requireActiveTenant(tenantId);
    const quotation = await this.repository.findQuotation(tenantId, quotationId);
    if (quotation === undefined) {
      throw new AppError('Quotation not found', {
        statusCode: 404,
        code: 'QUOTATION_NOT_FOUND',
      });
    }

    const now = this.now();
    let updated: Quotation;
    switch (input.action) {
      case 'send':
        updated = quotation.send(now);
        break;
      case 'accept':
        updated = quotation.accept(now);
        break;
      case 'decline':
        updated = quotation.decline(now);
        break;
      case 'expire':
        updated = quotation.expire(now);
        break;
    }

    const saved = await this.repository.saveQuotation(updated);

    // Accepting the price creates the commercial deal unless one already exists.
    let deal: Deal | undefined;
    if (saved.status === 'accepted') {
      deal = await this.repository.findDealByLead(tenantId, saved.leadId);
      deal ??= await this.repository.saveDeal(
        Deal.create({
          id: randomUUID(),
          tenantId,
          leadId: saved.leadId,
          quotationId: saved.id,
          valueCents: saved.amountCents,
          currency: saved.currency,
          createdBy: actorUserId,
          now,
        }),
      );
    }

    await this.audit?.record({
      tenantId,
      actorUserId,
      action: CRM_EVENT_TYPES.quotationUpdated,
      resourceType: 'quotation',
      resourceId: saved.id,
      metadata: { leadId: saved.leadId, action: input.action, status: saved.status },
      occurredAt: now,
    });
    await this.publish(CRM_EVENT_TYPES.quotationUpdated, tenantId, {
      tenantId,
      quotationId: saved.id,
      leadId: saved.leadId,
      status: saved.status,
    });

    return {
      quotation: toQuotationView(saved),
      deal: deal === undefined ? null : toDealView(deal),
    };
  }

  async listDeals(tenantId: string, limit?: number): Promise<readonly DealView[]> {
    await this.requireActiveTenant(tenantId);
    const deals = await this.repository.listDeals(tenantId, normalizeLimit(limit));
    return deals.map(toDealView);
  }

  async createDeal(
    tenantId: string,
    input: CreateDealRequest,
    actorUserId: string,
  ): Promise<DealView> {
    await this.requireActiveTenant(tenantId);
    const lead = await this.requireLead(tenantId, input.leadId);
    // Ensure the lead is present on the commercial board even when the deal is
    // created without a prior stage change.
    await this.ensurePipeline(lead);
    const now = this.now();

    if ((await this.repository.findDealByLead(tenantId, lead.leadId)) !== undefined) {
      throw AppError.conflict('This lead already has a deal', 'DEAL_EXISTS');
    }

    let quotation: Quotation | undefined;
    if (input.quotationId !== null && input.quotationId !== undefined) {
      quotation = await this.repository.findQuotation(tenantId, input.quotationId);
      if (quotation?.leadId !== lead.leadId) {
        throw new AppError('The quotation does not belong to this lead', {
          statusCode: 400,
          code: 'INVALID_QUOTATION',
          details: { field: 'quotationId' },
        });
      }
    }

    const valueCents = input.valueCents ?? quotation?.amountCents;
    if (valueCents === undefined) {
      throw new AppError('valueCents is required when no quotation is supplied', {
        statusCode: 400,
        code: 'INVALID_DEAL',
        details: { field: 'valueCents' },
      });
    }

    const deal = Deal.create({
      id: randomUUID(),
      tenantId,
      leadId: lead.leadId,
      valueCents,
      createdBy: actorUserId,
      now,
      ...(quotation === undefined ? {} : { quotationId: quotation.id }),
      ...(input.expectedCloseDate === undefined
        ? {}
        : { expectedCloseDate: input.expectedCloseDate }),
    });

    const saved = await this.repository.saveDeal(deal);
    await this.audit?.record({
      tenantId,
      actorUserId,
      action: CRM_EVENT_TYPES.dealCreated,
      resourceType: 'deal',
      resourceId: saved.id,
      metadata: { leadId: lead.leadId, valueCents: saved.valueCents },
      occurredAt: now,
    });
    await this.publish(CRM_EVENT_TYPES.dealCreated, tenantId, {
      tenantId,
      dealId: saved.id,
      leadId: lead.leadId,
      valueCents: saved.valueCents,
    });

    return toDealView(saved);
  }

  async updateDeal(
    tenantId: string,
    dealId: string,
    input: UpdateDealRequest,
    actorUserId: string,
  ): Promise<DealView> {
    await this.requireActiveTenant(tenantId);
    const deal = await this.repository.findDeal(tenantId, dealId);
    if (deal === undefined) {
      throw new AppError('Deal not found', { statusCode: 404, code: 'DEAL_NOT_FOUND' });
    }

    const now = this.now();
    const updated =
      input.action === 'win' ? deal.win(now) : deal.lose(input.lossReason ?? null, now);
    const saved = await this.repository.saveDeal(updated);

    const pipeline = await this.repository.findPipeline(tenantId, saved.leadId);
    if (pipeline !== undefined) {
      await this.tryAdvanceStage(
        pipeline,
        saved.status === 'won' ? 'won' : 'lost',
        actorUserId,
        saved.status === 'won' ? 'Deal won' : 'Deal lost',
        now,
      );
    }

    await this.audit?.record({
      tenantId,
      actorUserId,
      action: CRM_EVENT_TYPES.dealUpdated,
      resourceType: 'deal',
      resourceId: saved.id,
      metadata: { leadId: saved.leadId, action: input.action, valueCents: saved.valueCents },
      occurredAt: now,
    });
    await this.publish(CRM_EVENT_TYPES.dealUpdated, tenantId, {
      tenantId,
      dealId: saved.id,
      leadId: saved.leadId,
      status: saved.status,
      valueCents: saved.valueCents,
    });

    return toDealView(saved);
  }

  async getDashboard(tenantId: string, windowDays?: number): Promise<DashboardView> {
    await this.requireActiveTenant(tenantId);
    const days = normalizeWindowDays(windowDays);
    const now = this.now();
    const since = new Date(now.getTime() - days * 24 * 60 * 60 * 1_000);

    const leads = await this.leadDirectory.listCrmLeads(tenantId, DASHBOARD_ROW_LIMIT);
    const pipelines = await this.ensureProjectedPipelines(tenantId, leads, DASHBOARD_ROW_LIMIT);
    const [appointments, quotations, deals, performance] = await Promise.all([
      this.repository.listAppointmentsSince(tenantId, since, DASHBOARD_ROW_LIMIT),
      this.repository.listQuotationsSince(tenantId, since, DASHBOARD_ROW_LIMIT),
      this.repository.listDeals(tenantId, DASHBOARD_ROW_LIMIT),
      this.campaignPerformance.getPerformance(tenantId),
    ]);

    const windowPipelines = pipelines.filter(
      (pipeline) => pipeline.capturedAt.getTime() >= since.getTime(),
    );
    const pipelineByLead = new Map(
      pipelines.map((pipeline) => [pipeline.leadId, pipeline] as const),
    );

    const funnel: DashboardFunnelRow[] = PIPELINE_STAGES.map((stage) => ({
      stage,
      label: PIPELINE_STAGE_LABELS[stage],
      count: windowPipelines.filter((pipeline) => pipeline.stage === stage).length,
    }));

    const totalSpendCents = performance.campaigns.reduce(
      (total, campaign) => total + campaign.spendCents,
      0,
    );

    const wonDealsInWindow = deals.filter(
      (deal) =>
        deal.status === 'won' && deal.wonAt !== null && deal.wonAt.getTime() >= since.getTime(),
    );
    const lostDealsInWindow = deals.filter(
      (deal) =>
        deal.status === 'lost' && deal.lostAt !== null && deal.lostAt.getTime() >= since.getTime(),
    );
    const openDeals = deals.filter((deal) => deal.status === 'open');
    const wonValueCents = wonDealsInWindow.reduce((total, deal) => total + deal.valueCents, 0);
    const acceptedQuotations = quotations.filter((quotation) => quotation.status === 'accepted');

    const windowLeadIds = new Set(windowPipelines.map((pipeline) => pipeline.leadId));
    const wonDealsFromWindowLeads = deals.filter(
      (deal) => deal.status === 'won' && windowLeadIds.has(deal.leadId),
    );
    const allWonDeals = deals.filter((deal) => deal.status === 'won');
    const completedAppointments = appointments.filter(
      (appointment) => appointment.status === 'completed',
    ).length;
    const scheduledAppointments = appointments.filter(
      (appointment) => appointment.status === 'scheduled',
    ).length;

    const totals: DashboardTotals = {
      leads: windowPipelines.length,
      qualifiedLeads: windowPipelines.filter((pipeline) =>
        QUALIFIED_STAGES.includes(pipeline.stage),
      ).length,
      // Cancelled and no-show appointments are not demand. They stay visible in
      // the breakdown below but must not inflate the headline count, and future
      // bookings are excluded from `appointmentsCompleted`.
      appointments:
        completedAppointments + scheduledAppointments,
      appointmentsCompleted: completedAppointments,
      quotations: quotations.length,
      quotationsAccepted: acceptedQuotations.length,
      openDeals: openDeals.length,
      wonDeals: wonDealsInWindow.length,
      lostDeals: lostDealsInWindow.length,
      pipelineValueCents: openDeals.reduce((total, deal) => total + deal.valueCents, 0),
      wonValueCents,
      totalSpendCents,
      spendBasis: 'lifetime',
      // Cohort-consistent: deals won among the leads captured in this window,
      // over those same leads. Counting every deal won in the window against
      // only the leads captured in it could exceed 100%.
      conversionRate: percentage(wonDealsFromWindowLeads.length, windowPipelines.length),
      averageDealValueCents:
        wonDealsInWindow.length === 0 ? 0 : Math.round(wonValueCents / wonDealsInWindow.length),
      costPerLeadCents: perUnit(totalSpendCents, pipelines.length),
      costPerAcquisitionCents: perUnit(totalSpendCents, allWonDeals.length),
    };

    // Source and campaign rows are lifetime economics so their cost figures use
    // the same basis as the lifetime spend they divide by.
    const sources = this.buildSourceRows(
      pipelines,
      allWonDeals,
      pipelineByLead,
      performance,
    );
    const campaigns = this.buildCampaignRows(
      pipelines,
      allWonDeals,
      pipelineByLead,
      performance,
    );

    return {
      tenantId,
      windowDays: days,
      generatedAt: now,
      funnel,
      totals,
      sources,
      campaigns,
      appointments: {
        scheduled: appointments.filter((appointment) => appointment.status === 'scheduled').length,
        completed: appointments.filter((appointment) => appointment.status === 'completed').length,
        cancelled: appointments.filter((appointment) => appointment.status === 'cancelled').length,
        noShow: appointments.filter((appointment) => appointment.status === 'no_show').length,
        upcoming: appointments.filter(
          (appointment) =>
            appointment.status === 'scheduled' &&
            appointment.scheduledFor.getTime() >= now.getTime(),
        ).length,
      },
      quotations: {
        draft: quotations.filter((quotation) => quotation.status === 'draft').length,
        sent: quotations.filter((quotation) => quotation.status === 'sent').length,
        accepted: acceptedQuotations.length,
        declined: quotations.filter((quotation) => quotation.status === 'declined').length,
        expired: quotations.filter((quotation) => quotation.status === 'expired').length,
        // Open quotation value only: including declined, expired or already
        // accepted quotations overstates what is actually in play.
        totalValueCents: quotations
          .filter(
            (quotation) => quotation.status === 'draft' || quotation.status === 'sent',
          )
          .reduce((total, quotation) => total + quotation.amountCents, 0),
        acceptedValueCents: acceptedQuotations.reduce(
          (total, quotation) => total + quotation.amountCents,
          0,
        ),
      },
    };
  }

  private buildSourceRows(
    windowPipelines: readonly LeadPipeline[],
    wonDeals: readonly Deal[],
    pipelineByLead: ReadonlyMap<string, LeadPipeline>,
    performance: Awaited<ReturnType<CampaignPerformanceLookup['getPerformance']>>,
  ): readonly DashboardSourceRow[] {
    const spendByChannel = new Map<string, number>();
    for (const campaign of performance.campaigns) {
      spendByChannel.set(
        campaign.channel,
        (spendByChannel.get(campaign.channel) ?? 0) + campaign.spendCents,
      );
    }

    return LEAD_SOURCES.map((source) => {
      const sourcePipelines = windowPipelines.filter((pipeline) => pipeline.source === source);
      const sourceDeals = wonDeals.filter((deal) => {
        const pipeline = pipelineByLead.get(deal.leadId);
        return pipeline?.source === source;
      });
      const wonValueCents = sourceDeals.reduce((total, deal) => total + deal.valueCents, 0);
      // Facebook spend is attributed to the facebook source; every other
      // channel is first-party and therefore lands on `website`. `manual`
      // leads carry no acquisition spend.
      const spendCents =
        source === 'facebook'
          ? (spendByChannel.get('facebook') ?? 0)
          : source === 'website'
            ? [...spendByChannel.entries()]
                .filter(([channel]) => channel !== 'facebook')
                .reduce((total, [, spend]) => total + spend, 0)
            : 0;

      return {
        source,
        leads: sourcePipelines.length,
        wonDeals: sourceDeals.length,
        wonValueCents,
        spendCents,
        costPerLeadCents: perUnit(spendCents, sourcePipelines.length),
        costPerAcquisitionCents: perUnit(spendCents, sourceDeals.length),
      };
    });
  }

  private buildCampaignRows(
    windowPipelines: readonly LeadPipeline[],
    wonDeals: readonly Deal[],
    pipelineByLead: ReadonlyMap<string, LeadPipeline>,
    performance: Awaited<ReturnType<CampaignPerformanceLookup['getPerformance']>>,
  ): readonly DashboardCampaignRow[] {
    interface CampaignAccumulator {
      readonly key: string;
      readonly name: string;
      readonly channel: string;
      readonly spendCents: number;
      leads: number;
      wonDeals: number;
      wonValueCents: number;
    }

    const entries = new Map<string, CampaignAccumulator>();
    for (const campaign of performance.campaigns) {
      entries.set(campaign.key, {
        key: campaign.key,
        name: campaign.name,
        channel: campaign.channel,
        spendCents: campaign.spendCents,
        leads: 0,
        wonDeals: 0,
        wonValueCents: 0,
      });
    }

    const resolveKey = (pipeline: LeadPipeline): string => {
      const candidates = [pipeline.campaignKey, pipeline.campaignId].filter(
        (value): value is string => value !== null,
      );
      for (const candidate of candidates) {
        if (entries.has(candidate)) {
          return candidate;
        }
      }
      return '__unattributed';
    };

    entries.set('__unattributed', {
      key: '__unattributed',
      name: 'Unattributed',
      channel: 'other',
      spendCents: 0,
      leads: 0,
      wonDeals: 0,
      wonValueCents: 0,
    });

    for (const pipeline of windowPipelines) {
      const entry = entries.get(resolveKey(pipeline));
      if (entry !== undefined) {
        entry.leads += 1;
      }
    }

    for (const deal of wonDeals) {
      const pipeline = pipelineByLead.get(deal.leadId);
      if (pipeline === undefined) {
        continue;
      }
      const entry = entries.get(resolveKey(pipeline));
      if (entry !== undefined) {
        entry.wonDeals += 1;
        entry.wonValueCents += deal.valueCents;
      }
    }

    return [...entries.values()]
      .filter((entry) => entry.key !== '__unattributed' || entry.leads > 0 || entry.wonDeals > 0)
      .map((entry) => ({
        key: entry.key,
        name: entry.name,
        channel: entry.channel,
        leads: entry.leads,
        wonDeals: entry.wonDeals,
        wonValueCents: entry.wonValueCents,
        spendCents: entry.spendCents,
        costPerLeadCents: perUnit(entry.spendCents, entry.leads),
        costPerAcquisitionCents: perUnit(entry.spendCents, entry.wonDeals),
      }))
      .sort((left, right) => right.leads - left.leads || right.wonValueCents - left.wonValueCents);
  }

  /**
   * Creates the pipeline row for every lead that does not have one yet. This is
   * a projection, not a second source of truth: the stage is always read from
   * `crm.lead_pipelines` and the lead facts from discovery.
   */
  private async ensureProjectedPipelines(
    tenantId: string,
    leads: readonly CrmLeadSummary[],
    limit: number,
  ): Promise<readonly LeadPipeline[]> {
    const existing = await this.repository.listPipelines(
      tenantId,
      Math.max(limit, DASHBOARD_ROW_LIMIT),
    );
    const existingIds = new Set(existing.map((pipeline) => pipeline.leadId));
    const now = this.now();
    const missing = leads
      .filter((lead) => !existingIds.has(lead.leadId))
      .map((lead) =>
        LeadPipeline.project({
          tenantId,
          leadId: lead.leadId,
          source: lead.source,
          campaignId: lead.campaignId,
          campaignKey: lead.campaignKey,
          capturedAt: lead.capturedAt,
          now,
        }),
      );

    if (missing.length > 0) {
      await this.repository.ensurePipelines(missing);
      const refreshed = await this.repository.listPipelines(
        tenantId,
        Math.max(limit, DASHBOARD_ROW_LIMIT),
      );
      return refreshed;
    }

    return existing;
  }

  private async ensurePipeline(lead: CrmLeadSummary): Promise<LeadPipeline> {
    const existing = await this.repository.findPipeline(lead.tenantId, lead.leadId);
    if (existing !== undefined) {
      return existing;
    }

    const projected = LeadPipeline.project({
      tenantId: lead.tenantId,
      leadId: lead.leadId,
      source: lead.source,
      campaignId: lead.campaignId,
      campaignKey: lead.campaignKey,
      capturedAt: lead.capturedAt,
      now: this.now(),
    });
    return this.repository.savePipeline(projected);
  }

  /**
   * System-driven stage advance. It is best-effort: booking an appointment or
   * sending a quote must never fail because the lead was already further along
   * (or had been lost).
   */
  private async tryAdvanceStage(
    pipeline: LeadPipeline,
    to: PipelineStage,
    actorUserId: string,
    note: string,
    now: Date,
  ): Promise<void> {
    if (pipeline.stage === to || !pipeline.canTransitionTo(to)) {
      return;
    }
    const next = pipeline.transition(to, now);
    await this.saveStageChange(next, pipeline.stage, actorUserId, note, now);
  }

  private async saveStageChange(
    pipeline: LeadPipeline,
    fromStage: PipelineStage | null,
    actorUserId: string,
    note: string | null,
    now: Date,
  ): Promise<void> {
    const saved = await this.repository.savePipeline(pipeline);
    await this.repository.recordStageEvent({
      id: randomUUID(),
      tenantId: pipeline.tenantId,
      leadId: pipeline.leadId,
      fromStage,
      toStage: saved.stage,
      actorUserId,
      note,
      occurredAt: now,
    });
    await this.audit?.record({
      tenantId: pipeline.tenantId,
      actorUserId,
      action: CRM_EVENT_TYPES.stageChanged,
      resourceType: 'lead',
      resourceId: pipeline.leadId,
      metadata: { from: fromStage, to: saved.stage, note },
      occurredAt: now,
    });
    await this.publish(CRM_EVENT_TYPES.stageChanged, pipeline.tenantId, {
      tenantId: pipeline.tenantId,
      leadId: pipeline.leadId,
      fromStage,
      toStage: saved.stage,
    });
    this.logger.info(
      { tenantId: pipeline.tenantId, leadId: pipeline.leadId, from: fromStage, to: saved.stage },
      'pipeline stage changed',
    );
  }

  private async requireLead(tenantId: string, leadId: string): Promise<CrmLeadSummary> {
    const lead = await this.leadDirectory.findCrmLead(tenantId, leadId);
    if (lead === undefined) {
      throw new AppError('Lead not found', { statusCode: 404, code: 'LEAD_NOT_FOUND' });
    }
    return lead;
  }

  private async requireActiveTenant(tenantId: string): Promise<void> {
    const tenant = await this.tenantVerification.verify(tenantId);
    if (tenant.status === 'unknown') {
      throw new AppError('Tenant not found', { statusCode: 404, code: 'TENANT_NOT_FOUND' });
    }
    if (tenant.status !== 'verified') {
      throw new AppError('Tenant must be active before using the CRM', {
        statusCode: 409,
        code: 'TENANT_NOT_ELIGIBLE',
        details: { tenantStatus: tenant.tenantStatus },
      });
    }
  }

  private async publish(
    type: CrmEventType,
    tenantId: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const event: DomainEvent<CrmEventType, Readonly<Record<string, unknown>>> = {
      id: randomUUID(),
      type,
      occurredAt: this.now(),
      tenantId,
      payload,
    };
    await this.eventBus.publish(event);
  }
}
