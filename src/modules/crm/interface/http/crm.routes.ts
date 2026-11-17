import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  AppError,
  PERMISSIONS,
  authenticatedTenantId,
  permitAllGuards,
  type RequestAuthorizationGuards,
} from '../../../../shared/index.js';
import type {
  AppointmentView,
  CrmLeadDetailView,
  CrmLeadView,
  CrmService,
  DealView,
  PipelineView,
  QuotationView,
} from '../../application/crm-service.js';
import { APPOINTMENT_KINDS } from '../../domain/appointment.js';
import { PIPELINE_STAGES } from '../../domain/pipeline.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UuidSchema = z.string().regex(UUID_PATTERN, 'must be a UUID');

const ListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

const DashboardQuery = z
  .object({
    windowDays: z.coerce.number().int().min(1).max(365).optional(),
  })
  .strict();

const StageBody = z
  .object({
    stage: z.enum(PIPELINE_STAGES),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const AppointmentBody = z
  .object({
    leadId: UuidSchema,
    kind: z.enum(APPOINTMENT_KINDS).optional(),
    scheduledFor: z.coerce.date(),
    durationMinutes: z.number().int().min(15).max(480).optional(),
    location: z.string().trim().min(1).max(300).optional(),
    notes: z.string().trim().min(1).max(2_000).optional(),
    assignedUserId: z.string().trim().min(1).max(255).optional(),
  })
  .strict();

const AppointmentUpdateBody = z
  .object({
    action: z.enum(['complete', 'cancel', 'no_show', 'reschedule']),
    scheduledFor: z.coerce.date().optional(),
    durationMinutes: z.number().int().min(15).max(480).optional(),
    cancellationReason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const QuotationBody = z
  .object({
    leadId: UuidSchema,
    reference: z.string().trim().min(1).max(60).optional(),
    amountCents: z.number().int().min(0).max(100_000_000),
    validUntil: z.coerce.date().optional(),
    notes: z.string().trim().min(1).max(2_000).optional(),
  })
  .strict();

const QuotationUpdateBody = z
  .object({
    action: z.enum(['send', 'accept', 'decline', 'expire']),
  })
  .strict();

const DealBody = z
  .object({
    leadId: UuidSchema,
    quotationId: UuidSchema.optional(),
    valueCents: z.number().int().min(0).max(100_000_000).optional(),
    expectedCloseDate: z.coerce.date().optional(),
  })
  .strict();

const DealUpdateBody = z
  .object({
    action: z.enum(['win', 'lose']),
    lossReason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

function actorUserId(request: Request): string {
  return request.auth?.userId ?? 'system';
}

function parseUuid(value: unknown, field: string): string {
  const parsed = UuidSchema.safeParse(typeof value === 'string' ? value : undefined);
  if (!parsed.success) {
    throw new AppError(`${field} must be a UUID`, {
      statusCode: 400,
      code: 'INVALID_PATH_PARAMETER',
      details: { field },
    });
  }
  return parsed.data;
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function serializeLead(lead: CrmLeadView): Record<string, unknown> {
  return {
    leadId: lead.leadId,
    tenantId: lead.tenantId,
    source: lead.source,
    campaignId: lead.campaignId,
    campaignKey: lead.campaignKey,
    fullName: lead.fullName,
    email: lead.email,
    phone: lead.phone,
    postcode: lead.postcode,
    propertyType: lead.propertyType,
    loftType: lead.loftType,
    timeline: lead.timeline,
    budgetCents: lead.budgetCents,
    bedrooms: lead.bedrooms,
    leadStatus: lead.leadStatus,
    warmth: lead.warmth,
    capturedAt: lead.capturedAt.toISOString(),
    redactedAt: iso(lead.redactedAt),
    stage: lead.stage,
    stageChangedAt: lead.stageChangedAt.toISOString(),
  };
}

function serializePipeline(pipeline: PipelineView): Record<string, unknown> {
  return {
    tenantId: pipeline.tenantId,
    generatedAt: pipeline.generatedAt.toISOString(),
    stages: pipeline.stages.map((stage) => ({
      stage: stage.stage,
      label: stage.label,
      count: stage.count,
      leads: stage.leads.map(serializeLead),
    })),
    totals: pipeline.totals,
  };
}

function serializeAppointment(appointment: AppointmentView): Record<string, unknown> {
  return {
    id: appointment.id,
    leadId: appointment.leadId,
    kind: appointment.kind,
    status: appointment.status,
    scheduledFor: appointment.scheduledFor.toISOString(),
    durationMinutes: appointment.durationMinutes,
    location: appointment.location,
    notes: appointment.notes,
    assignedUserId: appointment.assignedUserId,
    completedAt: iso(appointment.completedAt),
    cancelledAt: iso(appointment.cancelledAt),
    cancellationReason: appointment.cancellationReason,
    createdAt: appointment.createdAt.toISOString(),
    updatedAt: appointment.updatedAt.toISOString(),
  };
}

function serializeQuotation(quotation: QuotationView): Record<string, unknown> {
  return {
    id: quotation.id,
    leadId: quotation.leadId,
    reference: quotation.reference,
    amountCents: quotation.amountCents,
    currency: quotation.currency,
    status: quotation.status,
    validUntil: iso(quotation.validUntil),
    notes: quotation.notes,
    sentAt: iso(quotation.sentAt),
    acceptedAt: iso(quotation.acceptedAt),
    declinedAt: iso(quotation.declinedAt),
    createdAt: quotation.createdAt.toISOString(),
    updatedAt: quotation.updatedAt.toISOString(),
  };
}

function serializeDeal(deal: DealView): Record<string, unknown> {
  return {
    id: deal.id,
    leadId: deal.leadId,
    quotationId: deal.quotationId,
    valueCents: deal.valueCents,
    currency: deal.currency,
    status: deal.status,
    expectedCloseDate: iso(deal.expectedCloseDate),
    lossReason: deal.lossReason,
    wonAt: iso(deal.wonAt),
    lostAt: iso(deal.lostAt),
    createdAt: deal.createdAt.toISOString(),
    updatedAt: deal.updatedAt.toISOString(),
  };
}

function serializeDetail(detail: CrmLeadDetailView): Record<string, unknown> {
  return {
    lead: serializeLead(detail.lead),
    stageHistory: detail.stageHistory.map((event) => ({
      id: event.id,
      fromStage: event.fromStage,
      toStage: event.toStage,
      actorUserId: event.actorUserId,
      note: event.note,
      occurredAt: event.occurredAt.toISOString(),
    })),
    appointments: detail.appointments.map(serializeAppointment),
    quotations: detail.quotations.map(serializeQuotation),
    deal: detail.deal === null ? null : serializeDeal(detail.deal),
  };
}

/**
 * CRM HTTP adapter.
 *
 * Tenant ids come from the authenticated principal and are corroborated by the
 * route parameter. Reads require `crm:read`; every mutation requires
 * `crm:manage`. The adapter performs transport validation only — stage rules,
 * money ranges and lifecycle transitions live in the domain.
 */
export function createCrmRouter(
  service: CrmService,
  guards: RequestAuthorizationGuards = permitAllGuards,
): Router {
  const router = Router();
  const read = guards.authorize(PERMISSIONS.crmRead);
  const manage = guards.authorize(PERMISSIONS.crmManage);

  router.get('/status', (_request, response) => {
    response.status(200).json({ module: 'crm', status: 'loaded' });
  });

  router.get('/tenants/:tenantId/pipeline', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const pipeline = await service.getPipeline(tenantId, query.limit);
    response.status(200).json(serializePipeline(pipeline));
  });

  router.get('/tenants/:tenantId/leads/:leadId', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const leadId = parseUuid(request.params.leadId, 'leadId');
    const detail = await service.getLeadDetail(tenantId, leadId);
    response.status(200).json(serializeDetail(detail));
  });

  router.patch('/tenants/:tenantId/leads/:leadId/stage', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const leadId = parseUuid(request.params.leadId, 'leadId');
    const body = StageBody.parse(request.body as unknown);
    const lead = await service.transitionStage(
      tenantId,
      leadId,
      body.stage,
      actorUserId(request),
      body.note,
    );
    response.status(200).json(serializeLead(lead));
  });

  router.get('/tenants/:tenantId/appointments', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const appointments = await service.listAppointments(tenantId, query.limit);
    response.status(200).json({ appointments: appointments.map(serializeAppointment) });
  });

  router.post('/tenants/:tenantId/appointments', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = AppointmentBody.parse(request.body as unknown);
    const appointment = await service.createAppointment(
      tenantId,
      {
        leadId: body.leadId,
        scheduledFor: body.scheduledFor,
        ...(body.kind === undefined ? {} : { kind: body.kind }),
        ...(body.durationMinutes === undefined ? {} : { durationMinutes: body.durationMinutes }),
        ...(body.location === undefined ? {} : { location: body.location }),
        ...(body.notes === undefined ? {} : { notes: body.notes }),
        ...(body.assignedUserId === undefined ? {} : { assignedUserId: body.assignedUserId }),
      },
      actorUserId(request),
    );

    response
      .status(201)
      .location(`${request.baseUrl}/tenants/${tenantId}/appointments/${appointment.id}`)
      .json(serializeAppointment(appointment));
  });

  router.patch(
    '/tenants/:tenantId/appointments/:appointmentId',
    manage,
    async (request, response) => {
      const tenantId = authenticatedTenantId(request);
      const appointmentId = parseUuid(request.params.appointmentId, 'appointmentId');
      const body = AppointmentUpdateBody.parse(request.body as unknown);
      const appointment = await service.updateAppointment(
        tenantId,
        appointmentId,
        {
          action: body.action,
          ...(body.scheduledFor === undefined ? {} : { scheduledFor: body.scheduledFor }),
          ...(body.durationMinutes === undefined ? {} : { durationMinutes: body.durationMinutes }),
          ...(body.cancellationReason === undefined
            ? {}
            : { cancellationReason: body.cancellationReason }),
        },
        actorUserId(request),
      );
      response.status(200).json(serializeAppointment(appointment));
    },
  );

  router.get('/tenants/:tenantId/quotations', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const quotations = await service.listQuotations(tenantId, query.limit);
    response.status(200).json({ quotations: quotations.map(serializeQuotation) });
  });

  router.post('/tenants/:tenantId/quotations', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = QuotationBody.parse(request.body as unknown);
    const result = await service.createQuotation(
      tenantId,
      {
        leadId: body.leadId,
        amountCents: body.amountCents,
        ...(body.reference === undefined ? {} : { reference: body.reference }),
        ...(body.validUntil === undefined ? {} : { validUntil: body.validUntil }),
        ...(body.notes === undefined ? {} : { notes: body.notes }),
      },
      actorUserId(request),
    );

    response.status(201).json({
      quotation: serializeQuotation(result.quotation),
      deal: result.deal === null ? null : serializeDeal(result.deal),
    });
  });

  router.patch('/tenants/:tenantId/quotations/:quotationId', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const quotationId = parseUuid(request.params.quotationId, 'quotationId');
    const body = QuotationUpdateBody.parse(request.body as unknown);
    const result = await service.updateQuotation(
      tenantId,
      quotationId,
      { action: body.action },
      actorUserId(request),
    );
    response.status(200).json({
      quotation: serializeQuotation(result.quotation),
      deal: result.deal === null ? null : serializeDeal(result.deal),
    });
  });

  router.get('/tenants/:tenantId/deals', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const deals = await service.listDeals(tenantId, query.limit);
    response.status(200).json({ deals: deals.map(serializeDeal) });
  });

  router.post('/tenants/:tenantId/deals', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = DealBody.parse(request.body as unknown);
    const deal = await service.createDeal(
      tenantId,
      {
        leadId: body.leadId,
        ...(body.quotationId === undefined ? {} : { quotationId: body.quotationId }),
        ...(body.valueCents === undefined ? {} : { valueCents: body.valueCents }),
        ...(body.expectedCloseDate === undefined
          ? {}
          : { expectedCloseDate: body.expectedCloseDate }),
      },
      actorUserId(request),
    );

    response
      .status(201)
      .location(`${request.baseUrl}/tenants/${tenantId}/deals/${deal.id}`)
      .json(serializeDeal(deal));
  });

  router.patch('/tenants/:tenantId/deals/:dealId', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const dealId = parseUuid(request.params.dealId, 'dealId');
    const body = DealUpdateBody.parse(request.body as unknown);
    const deal = await service.updateDeal(
      tenantId,
      dealId,
      {
        action: body.action,
        ...(body.lossReason === undefined ? {} : { lossReason: body.lossReason }),
      },
      actorUserId(request),
    );
    response.status(200).json(serializeDeal(deal));
  });

  router.get('/tenants/:tenantId/dashboard', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = DashboardQuery.parse(request.query);
    const dashboard = await service.getDashboard(tenantId, query.windowDays);
    response.status(200).json({
      tenantId: dashboard.tenantId,
      windowDays: dashboard.windowDays,
      generatedAt: dashboard.generatedAt.toISOString(),
      funnel: dashboard.funnel,
      totals: dashboard.totals,
      sources: dashboard.sources,
      campaigns: dashboard.campaigns,
      appointments: dashboard.appointments,
      quotations: dashboard.quotations,
    });
  });

  return router;
}
