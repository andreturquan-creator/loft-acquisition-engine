import { randomUUID } from 'node:crypto';
import { AppError } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import type { CrmRepository, StageEventRecord } from '../application/ports/crm-repository.js';
import {
  Appointment,
  isAppointmentKind,
  isAppointmentStatus,
  type AppointmentKind,
  type AppointmentStatus,
} from '../domain/appointment.js';
import { Deal, isDealStatus, type DealStatus } from '../domain/deal.js';
import {
  isCrmLeadSource,
  isPipelineStage,
  LeadPipeline,
  type CrmLeadSource,
  type PipelineStage,
} from '../domain/pipeline.js';
import { isQuotationStatus, Quotation, type QuotationStatus } from '../domain/quotation.js';

const PIPELINE_COLUMNS = `tenant_id, lead_id, stage, source, campaign_id, campaign_key,
  captured_at, stage_changed_at, created_at, updated_at`;

const APPOINTMENT_COLUMNS = `id, tenant_id, lead_id, kind, status, scheduled_for,
  duration_minutes, location, notes, assigned_user_id, created_by, completed_at,
  cancelled_at, cancellation_reason, created_at, updated_at`;

const QUOTATION_COLUMNS = `id, tenant_id, lead_id, reference, amount_cents, currency, status,
  valid_until, notes, created_by, sent_at, accepted_at, declined_at, created_at, updated_at`;

const DEAL_COLUMNS = `id, tenant_id, lead_id, quotation_id, value_cents, currency, status,
  expected_close_date, loss_reason, created_by, won_at, lost_at, created_at, updated_at`;

interface PipelineRow extends Record<string, unknown> {
  readonly tenant_id: string;
  readonly lead_id: string;
  readonly stage: string;
  readonly source: string;
  readonly campaign_id: string | null;
  readonly campaign_key: string | null;
  readonly captured_at: Date | string;
  readonly stage_changed_at: Date | string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface AppointmentRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly lead_id: string;
  readonly kind: string;
  readonly status: string;
  readonly scheduled_for: Date | string;
  readonly duration_minutes: number;
  readonly location: string | null;
  readonly notes: string | null;
  readonly assigned_user_id: string | null;
  readonly created_by: string;
  readonly completed_at: Date | string | null;
  readonly cancelled_at: Date | string | null;
  readonly cancellation_reason: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface QuotationRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly lead_id: string;
  readonly reference: string;
  readonly amount_cents: number;
  readonly currency: string;
  readonly status: string;
  readonly valid_until: Date | string | null;
  readonly notes: string | null;
  readonly created_by: string;
  readonly sent_at: Date | string | null;
  readonly accepted_at: Date | string | null;
  readonly declined_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface DealRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly lead_id: string;
  readonly quotation_id: string | null;
  readonly value_cents: number;
  readonly currency: string;
  readonly status: string;
  readonly expected_close_date: Date | string | null;
  readonly loss_reason: string | null;
  readonly created_by: string;
  readonly won_at: Date | string | null;
  readonly lost_at: Date | string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface StageEventRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly lead_id: string;
  readonly from_stage: string | null;
  readonly to_stage: string;
  readonly actor_user_id: string;
  readonly note: string | null;
  readonly occurred_at: Date | string;
}

function corrupt(field: string): AppError {
  return new AppError(`Stored CRM record has an invalid ${field}`, {
    statusCode: 500,
    code: 'CRM_DATA_CORRUPT',
    details: { field },
  });
}

function notFound(resource: string): AppError {
  return new AppError(`${resource} not found`, {
    statusCode: 404,
    code: 'CRM_NOT_FOUND',
  });
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === '23505'
  );
}

function constraintName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('constraint' in error)) {
    return undefined;
  }
  const constraint = (error as { readonly constraint?: unknown }).constraint;
  return typeof constraint === 'string' ? constraint : undefined;
}

function toDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw corrupt(field);
  }
  return date;
}

function toNullableDate(value: Date | string | null, field: string): Date | null {
  return value === null ? null : toDate(value, field);
}

function toStage(value: string): PipelineStage {
  if (!isPipelineStage(value)) {
    throw corrupt('stage');
  }
  return value;
}

function toSource(value: string): CrmLeadSource {
  if (!isCrmLeadSource(value)) {
    throw corrupt('source');
  }
  return value;
}

function toAppointmentKind(value: string): AppointmentKind {
  if (!isAppointmentKind(value)) {
    throw corrupt('kind');
  }
  return value;
}

function toAppointmentStatus(value: string): AppointmentStatus {
  if (!isAppointmentStatus(value)) {
    throw corrupt('status');
  }
  return value;
}

function toQuotationStatus(value: string): QuotationStatus {
  if (!isQuotationStatus(value)) {
    throw corrupt('status');
  }
  return value;
}

function toDealStatus(value: string): DealStatus {
  if (!isDealStatus(value)) {
    throw corrupt('status');
  }
  return value;
}

function mapPipeline(row: PipelineRow): LeadPipeline {
  return LeadPipeline.reconstitute({
    tenantId: row.tenant_id,
    leadId: row.lead_id,
    stage: toStage(row.stage),
    source: toSource(row.source),
    campaignId: row.campaign_id,
    campaignKey: row.campaign_key,
    capturedAt: toDate(row.captured_at, 'captured_at'),
    stageChangedAt: toDate(row.stage_changed_at, 'stage_changed_at'),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapAppointment(row: AppointmentRow): Appointment {
  return Appointment.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    leadId: row.lead_id,
    kind: toAppointmentKind(row.kind),
    status: toAppointmentStatus(row.status),
    scheduledFor: toDate(row.scheduled_for, 'scheduled_for'),
    durationMinutes: Number(row.duration_minutes),
    location: row.location,
    notes: row.notes,
    assignedUserId: row.assigned_user_id,
    createdBy: row.created_by,
    completedAt: toNullableDate(row.completed_at, 'completed_at'),
    cancelledAt: toNullableDate(row.cancelled_at, 'cancelled_at'),
    cancellationReason: row.cancellation_reason,
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapQuotation(row: QuotationRow): Quotation {
  return Quotation.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    leadId: row.lead_id,
    reference: row.reference,
    amountCents: Number(row.amount_cents),
    currency: row.currency,
    status: toQuotationStatus(row.status),
    validUntil: toNullableDate(row.valid_until, 'valid_until'),
    notes: row.notes,
    createdBy: row.created_by,
    sentAt: toNullableDate(row.sent_at, 'sent_at'),
    acceptedAt: toNullableDate(row.accepted_at, 'accepted_at'),
    declinedAt: toNullableDate(row.declined_at, 'declined_at'),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapDeal(row: DealRow): Deal {
  return Deal.reconstitute({
    id: row.id,
    tenantId: row.tenant_id,
    leadId: row.lead_id,
    quotationId: row.quotation_id,
    valueCents: Number(row.value_cents),
    currency: row.currency,
    status: toDealStatus(row.status),
    expectedCloseDate: toNullableDate(row.expected_close_date, 'expected_close_date'),
    lossReason: row.loss_reason,
    createdBy: row.created_by,
    wonAt: toNullableDate(row.won_at, 'won_at'),
    lostAt: toNullableDate(row.lost_at, 'lost_at'),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function mapStageEvent(row: StageEventRow): StageEventRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    leadId: row.lead_id,
    fromStage: row.from_stage === null ? null : toStage(row.from_stage),
    toStage: toStage(row.to_stage),
    actorUserId: row.actor_user_id,
    note: row.note,
    occurredAt: toDate(row.occurred_at, 'occurred_at'),
  };
}

function requireRow<Row>(rows: readonly Row[], resource: string): Row {
  const row = rows[0];
  if (row === undefined) {
    throw notFound(resource);
  }
  return row;
}

/**
 * PostgreSQL adapter for `crm.*`.
 *
 * Every statement is parameterized. Mutations use the tenant id as a write
 * predicate, so an id from another tenant updates zero rows and is reported as
 * 404 rather than silently succeeding.
 */
export class PostgresCrmRepository implements CrmRepository {
  constructor(private readonly database: Database) {}

  async ensurePipelines(pipelines: readonly LeadPipeline[]): Promise<void> {
    if (pipelines.length === 0) {
      return;
    }

    await this.database.transaction(async (transaction) => {
      for (const pipeline of pipelines) {
        const snapshot = pipeline.toSnapshot();
        await transaction.query(
          `INSERT INTO crm.lead_pipelines (
             tenant_id, lead_id, stage, source, campaign_id, campaign_key,
             captured_at, stage_changed_at, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (tenant_id, lead_id) DO NOTHING`,
          [
            snapshot.tenantId,
            snapshot.leadId,
            snapshot.stage,
            snapshot.source,
            snapshot.campaignId,
            snapshot.campaignKey,
            snapshot.capturedAt,
            snapshot.stageChangedAt,
            snapshot.createdAt,
            snapshot.updatedAt,
          ],
        );
      }
    });
  }

  async listPipelines(tenantId: string, limit: number): Promise<readonly LeadPipeline[]> {
    const result = await this.database.query<PipelineRow>(
      `SELECT ${PIPELINE_COLUMNS}
       FROM crm.lead_pipelines
       WHERE tenant_id = $1
       ORDER BY captured_at DESC, lead_id ASC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapPipeline);
  }

  async listPipelinesSince(
    tenantId: string,
    since: Date,
    limit: number,
  ): Promise<readonly LeadPipeline[]> {
    const result = await this.database.query<PipelineRow>(
      `SELECT ${PIPELINE_COLUMNS}
       FROM crm.lead_pipelines
       WHERE tenant_id = $1 AND captured_at >= $2
       ORDER BY captured_at DESC, lead_id ASC
       LIMIT $3`,
      [tenantId, since, limit],
    );

    return result.rows.map(mapPipeline);
  }

  async findPipeline(tenantId: string, leadId: string): Promise<LeadPipeline | undefined> {
    const result = await this.database.query<PipelineRow>(
      `SELECT ${PIPELINE_COLUMNS}
       FROM crm.lead_pipelines
       WHERE tenant_id = $1 AND lead_id = $2
       LIMIT 1`,
      [tenantId, leadId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapPipeline(row);
  }

  async savePipeline(pipeline: LeadPipeline): Promise<LeadPipeline> {
    const snapshot = pipeline.toSnapshot();
    const result = await this.database.query<PipelineRow>(
      `INSERT INTO crm.lead_pipelines (
         tenant_id, lead_id, stage, source, campaign_id, campaign_key,
         captured_at, stage_changed_at, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (tenant_id, lead_id) DO UPDATE
         SET stage = EXCLUDED.stage,
             stage_changed_at = EXCLUDED.stage_changed_at,
             updated_at = EXCLUDED.updated_at
       RETURNING ${PIPELINE_COLUMNS}`,
      [
        snapshot.tenantId,
        snapshot.leadId,
        snapshot.stage,
        snapshot.source,
        snapshot.campaignId,
        snapshot.campaignKey,
        snapshot.capturedAt,
        snapshot.stageChangedAt,
        snapshot.createdAt,
        snapshot.updatedAt,
      ],
    );

    return mapPipeline(requireRow(result.rows, 'Pipeline'));
  }

  async recordStageEvent(event: StageEventRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO crm.lead_stage_events (
         id, tenant_id, lead_id, from_stage, to_stage, actor_user_id, note, occurred_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        event.id,
        event.tenantId,
        event.leadId,
        event.fromStage,
        event.toStage,
        event.actorUserId,
        event.note,
        event.occurredAt,
      ],
    );
  }

  async listStageEvents(
    tenantId: string,
    leadId: string,
    limit: number,
  ): Promise<readonly StageEventRecord[]> {
    const result = await this.database.query<StageEventRow>(
      `SELECT id, tenant_id, lead_id, from_stage, to_stage, actor_user_id, note, occurred_at
       FROM crm.lead_stage_events
       WHERE tenant_id = $1 AND lead_id = $2
       ORDER BY occurred_at DESC
       LIMIT $3`,
      [tenantId, leadId, limit],
    );

    return result.rows.map(mapStageEvent);
  }

  async saveAppointment(appointment: Appointment): Promise<Appointment> {
    const s = appointment.toSnapshot();
    const result = await this.database.query<AppointmentRow>(
      `INSERT INTO crm.appointments (
         id, tenant_id, lead_id, kind, status, scheduled_for, duration_minutes, location,
         notes, assigned_user_id, created_by, completed_at, cancelled_at,
         cancellation_reason, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (id) DO UPDATE
         SET kind = EXCLUDED.kind,
             status = EXCLUDED.status,
             scheduled_for = EXCLUDED.scheduled_for,
             duration_minutes = EXCLUDED.duration_minutes,
             location = EXCLUDED.location,
             notes = EXCLUDED.notes,
             assigned_user_id = EXCLUDED.assigned_user_id,
             completed_at = EXCLUDED.completed_at,
             cancelled_at = EXCLUDED.cancelled_at,
             cancellation_reason = EXCLUDED.cancellation_reason,
             updated_at = EXCLUDED.updated_at
         WHERE crm.appointments.tenant_id = EXCLUDED.tenant_id
       RETURNING ${APPOINTMENT_COLUMNS}`,
      [
        s.id,
        s.tenantId,
        s.leadId,
        s.kind,
        s.status,
        s.scheduledFor,
        s.durationMinutes,
        s.location,
        s.notes,
        s.assignedUserId,
        s.createdBy,
        s.completedAt,
        s.cancelledAt,
        s.cancellationReason,
        s.createdAt,
        s.updatedAt,
      ],
    );

    return mapAppointment(requireRow(result.rows, 'Appointment'));
  }

  async findAppointment(tenantId: string, appointmentId: string): Promise<Appointment | undefined> {
    const result = await this.database.query<AppointmentRow>(
      `SELECT ${APPOINTMENT_COLUMNS}
       FROM crm.appointments
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, appointmentId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapAppointment(row);
  }

  async listAppointments(tenantId: string, limit: number): Promise<readonly Appointment[]> {
    const result = await this.database.query<AppointmentRow>(
      `SELECT ${APPOINTMENT_COLUMNS}
       FROM crm.appointments
       WHERE tenant_id = $1
       ORDER BY scheduled_for DESC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapAppointment);
  }

  async listAppointmentsForLead(
    tenantId: string,
    leadId: string,
    limit: number,
  ): Promise<readonly Appointment[]> {
    const result = await this.database.query<AppointmentRow>(
      `SELECT ${APPOINTMENT_COLUMNS}
       FROM crm.appointments
       WHERE tenant_id = $1 AND lead_id = $2
       ORDER BY scheduled_for DESC
       LIMIT $3`,
      [tenantId, leadId, limit],
    );

    return result.rows.map(mapAppointment);
  }

  async listAppointmentsSince(
    tenantId: string,
    since: Date,
    limit: number,
  ): Promise<readonly Appointment[]> {
    const result = await this.database.query<AppointmentRow>(
      `SELECT ${APPOINTMENT_COLUMNS}
       FROM crm.appointments
       WHERE tenant_id = $1 AND scheduled_for >= $2
       ORDER BY scheduled_for DESC
       LIMIT $3`,
      [tenantId, since, limit],
    );

    return result.rows.map(mapAppointment);
  }

  async saveQuotation(quotation: Quotation): Promise<Quotation> {
    const s = quotation.toSnapshot();
    try {
      const result = await this.database.query<QuotationRow>(
        `INSERT INTO crm.quotations (
           id, tenant_id, lead_id, reference, amount_cents, currency, status, valid_until,
           notes, created_by, sent_at, accepted_at, declined_at, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (id) DO UPDATE
           SET reference = EXCLUDED.reference,
               amount_cents = EXCLUDED.amount_cents,
               currency = EXCLUDED.currency,
               status = EXCLUDED.status,
               valid_until = EXCLUDED.valid_until,
               notes = EXCLUDED.notes,
               sent_at = EXCLUDED.sent_at,
               accepted_at = EXCLUDED.accepted_at,
               declined_at = EXCLUDED.declined_at,
               updated_at = EXCLUDED.updated_at
         WHERE crm.quotations.tenant_id = EXCLUDED.tenant_id
         RETURNING ${QUOTATION_COLUMNS}`,
        [
          s.id,
          s.tenantId,
          s.leadId,
          s.reference,
          s.amountCents,
          s.currency,
          s.status,
          s.validUntil,
          s.notes,
          s.createdBy,
          s.sentAt,
          s.acceptedAt,
          s.declinedAt,
          s.createdAt,
          s.updatedAt,
        ],
      );

      return mapQuotation(requireRow(result.rows, 'Quotation'));
    } catch (error) {
      if (isUniqueViolation(error) && constraintName(error)?.includes('reference')) {
        throw AppError.conflict(
          'A quotation with this reference already exists',
          'QUOTATION_REFERENCE_TAKEN',
        );
      }
      throw error;
    }
  }

  async findQuotation(tenantId: string, quotationId: string): Promise<Quotation | undefined> {
    const result = await this.database.query<QuotationRow>(
      `SELECT ${QUOTATION_COLUMNS}
       FROM crm.quotations
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, quotationId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapQuotation(row);
  }

  async listQuotations(tenantId: string, limit: number): Promise<readonly Quotation[]> {
    const result = await this.database.query<QuotationRow>(
      `SELECT ${QUOTATION_COLUMNS}
       FROM crm.quotations
       WHERE tenant_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapQuotation);
  }

  async listQuotationsForLead(
    tenantId: string,
    leadId: string,
    limit: number,
  ): Promise<readonly Quotation[]> {
    const result = await this.database.query<QuotationRow>(
      `SELECT ${QUOTATION_COLUMNS}
       FROM crm.quotations
       WHERE tenant_id = $1 AND lead_id = $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [tenantId, leadId, limit],
    );

    return result.rows.map(mapQuotation);
  }

  async listQuotationsSince(
    tenantId: string,
    since: Date,
    limit: number,
  ): Promise<readonly Quotation[]> {
    const result = await this.database.query<QuotationRow>(
      `SELECT ${QUOTATION_COLUMNS}
       FROM crm.quotations
       WHERE tenant_id = $1 AND created_at >= $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [tenantId, since, limit],
    );

    return result.rows.map(mapQuotation);
  }

  async saveDeal(deal: Deal): Promise<Deal> {
    const s = deal.toSnapshot();
    try {
      const result = await this.database.query<DealRow>(
        `INSERT INTO crm.deals (
           id, tenant_id, lead_id, quotation_id, value_cents, currency, status,
           expected_close_date, loss_reason, created_by, won_at, lost_at, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (id) DO UPDATE
           SET value_cents = EXCLUDED.value_cents,
               currency = EXCLUDED.currency,
               status = EXCLUDED.status,
               expected_close_date = EXCLUDED.expected_close_date,
               loss_reason = EXCLUDED.loss_reason,
               won_at = EXCLUDED.won_at,
               lost_at = EXCLUDED.lost_at,
               updated_at = EXCLUDED.updated_at
         WHERE crm.deals.tenant_id = EXCLUDED.tenant_id
         RETURNING ${DEAL_COLUMNS}`,
        [
          s.id,
          s.tenantId,
          s.leadId,
          s.quotationId,
          s.valueCents,
          s.currency,
          s.status,
          s.expectedCloseDate,
          s.lossReason,
          s.createdBy,
          s.wonAt,
          s.lostAt,
          s.createdAt,
          s.updatedAt,
        ],
      );

      return mapDeal(requireRow(result.rows, 'Deal'));
    } catch (error) {
      if (isUniqueViolation(error) && constraintName(error) === 'deals_tenant_lead_uq') {
        throw AppError.conflict('This lead already has a deal', 'DEAL_EXISTS');
      }
      if (isUniqueViolation(error) && constraintName(error) === 'deals_quotation_fk') {
        throw AppError.conflict(
          'The quotation does not belong to this tenant',
          'INVALID_QUOTATION',
        );
      }
      throw error;
    }
  }

  async findDeal(tenantId: string, dealId: string): Promise<Deal | undefined> {
    const result = await this.database.query<DealRow>(
      `SELECT ${DEAL_COLUMNS}
       FROM crm.deals
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, dealId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapDeal(row);
  }

  async findDealByLead(tenantId: string, leadId: string): Promise<Deal | undefined> {
    const result = await this.database.query<DealRow>(
      `SELECT ${DEAL_COLUMNS}
       FROM crm.deals
       WHERE tenant_id = $1 AND lead_id = $2
       LIMIT 1`,
      [tenantId, leadId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapDeal(row);
  }

  async listDeals(tenantId: string, limit: number): Promise<readonly Deal[]> {
    const result = await this.database.query<DealRow>(
      `SELECT ${DEAL_COLUMNS}
       FROM crm.deals
       WHERE tenant_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapDeal);
  }
}

/** Exposed for the service's stage-event identity generation. */
export function newStageEventId(): string {
  return randomUUID();
}
