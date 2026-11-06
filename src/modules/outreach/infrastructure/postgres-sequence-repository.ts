import type { Database, DatabaseExecutor } from '../../../shared/index.js';
import type { Channel } from '../domain/channel.js';
import { SequenceEnrollment } from '../domain/enrollment.js';
import { sequenceCodeTaken, sequenceDataCorrupt } from '../domain/errors.js';
import type { LeadQualification, LeadWarmth } from '../domain/lead-signals.js';
import { Sequence, isSequenceStatus } from '../domain/sequence.js';
import { createSendingWindow } from '../domain/zoned-time.js';
import type {
  EnrollmentInsertOutcome,
  SequenceListOptions,
  SequenceRepository,
} from '../application/ports/sequence-repository.js';
import type { OutboxEventRecord } from '../application/ports/outbox.js';
import {
  isUniqueViolation,
  toDate,
  toInteger,
  toNullableText,
  toRecord,
  toText,
  type CorruptFactory,
} from './row-mapping.js';

const SEQUENCE_COLUMNS = `s.id, s.tenant_id, s.code, s.name, s.status, s.daily_limit,
  s.window_start_minute, s.window_end_minute, s.window_timezone,
  s.trigger_min_warmth, s.trigger_min_qualification, s.created_at, s.updated_at,
  COALESCE(
    (
      SELECT json_agg(step ORDER BY step.step_number)
      FROM (
        SELECT step_number, channel, template_id, delay_minutes
        FROM outreach.sequence_steps
        WHERE sequence_id = s.id
        ORDER BY step_number
      ) AS step
    ),
    '[]'::json
  ) AS steps`;

const ENROLLMENT_COLUMNS = `id, tenant_id, sequence_id, lead_id, status, current_step,
  next_dispatch_at, enrolled_at, updated_at, stopped_reason`;

interface SequenceRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly code: string;
  readonly name: string;
  readonly status: string;
  readonly daily_limit: number | string;
  readonly window_start_minute: number | string;
  readonly window_end_minute: number | string;
  readonly window_timezone: string;
  readonly trigger_min_warmth: string | null;
  readonly trigger_min_qualification: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly steps: unknown;
}

interface EnrollmentRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly sequence_id: string;
  readonly lead_id: string;
  readonly status: string;
  readonly current_step: number | string;
  readonly next_dispatch_at: Date | string;
  readonly enrolled_at: Date | string;
  readonly updated_at: Date | string;
  readonly stopped_reason: string | null;
}

const corrupt: CorruptFactory = (field) => sequenceDataCorrupt(field);

function toChannel(value: unknown, field: string): Channel {
  const channel = toText(value, field, corrupt);
  if (channel !== 'email' && channel !== 'sms' && channel !== 'whatsapp') {
    throw sequenceDataCorrupt(field);
  }
  return channel;
}

function toOptionalWarmth(value: unknown): LeadWarmth | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value !== 'hot' && value !== 'warm' && value !== 'cool' && value !== 'cold') {
    throw sequenceDataCorrupt('trigger_min_warmth');
  }
  return value;
}

function toOptionalQualification(value: unknown): LeadQualification | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (value !== 'qualified' && value !== 'nurture' && value !== 'disqualified') {
    throw sequenceDataCorrupt('trigger_min_qualification');
  }
  return value;
}

function toSteps(value: unknown): readonly {
  readonly stepNumber: number;
  readonly channel: Channel;
  readonly templateId: string;
  readonly delayMinutes: number;
}[] {
  if (!Array.isArray(value)) {
    throw sequenceDataCorrupt('steps');
  }

  return value.map((item, index) => {
    const record = toRecord(item, `steps.${index}`, corrupt);
    return {
      stepNumber: toInteger(record.step_number, `steps.${index}.step_number`, corrupt),
      channel: toChannel(record.channel, `steps.${index}.channel`),
      templateId: toText(record.template_id, `steps.${index}.template_id`, corrupt),
      delayMinutes: toInteger(record.delay_minutes, `steps.${index}.delay_minutes`, corrupt),
    };
  });
}

function mapSequence(row: SequenceRow): Sequence {
  return Sequence.reconstitute({
    id: toText(row.id, 'id', corrupt),
    tenantId: toText(row.tenant_id, 'tenant_id', corrupt),
    code: toText(row.code, 'code', corrupt),
    name: toText(row.name, 'name', corrupt),
    status: (() => {
      const status = toText(row.status, 'status', corrupt);
      if (!isSequenceStatus(status)) {
        throw sequenceDataCorrupt('status');
      }
      return status;
    })(),
    dailyLimit: toInteger(row.daily_limit, 'daily_limit', corrupt),
    sendingWindow: createSendingWindow({
      startMinute: toInteger(row.window_start_minute, 'window_start_minute', corrupt),
      endMinute: toInteger(row.window_end_minute, 'window_end_minute', corrupt),
      timeZone: toText(row.window_timezone, 'window_timezone', corrupt),
    }),
    trigger: {
      minWarmth: toOptionalWarmth(row.trigger_min_warmth),
      minQualification: toOptionalQualification(row.trigger_min_qualification),
    },
    steps: toSteps(row.steps),
    createdAt: toDate(row.created_at, 'created_at', corrupt),
    updatedAt: toDate(row.updated_at, 'updated_at', corrupt),
  });
}

function mapEnrollment(row: EnrollmentRow): SequenceEnrollment {
  const status = toText(row.status, 'enrolment.status', corrupt);
  if (status !== 'active' && status !== 'completed' && status !== 'stopped') {
    throw sequenceDataCorrupt('enrolment.status');
  }

  return SequenceEnrollment.reconstitute({
    id: toText(row.id, 'enrolment.id', corrupt),
    tenantId: toText(row.tenant_id, 'enrolment.tenant_id', corrupt),
    sequenceId: toText(row.sequence_id, 'enrolment.sequence_id', corrupt),
    leadId: toText(row.lead_id, 'enrolment.lead_id', corrupt),
    status,
    currentStep: toInteger(row.current_step, 'enrolment.current_step', corrupt),
    nextDispatchAt: toDate(row.next_dispatch_at, 'enrolment.next_dispatch_at', corrupt),
    enrolledAt: toDate(row.enrolled_at, 'enrolment.enrolled_at', corrupt),
    updatedAt: toDate(row.updated_at, 'enrolment.updated_at', corrupt),
    stoppedReason: toNullableText(row.stopped_reason, 'enrolment.stopped_reason', corrupt),
  });
}

async function insertOutbox(executor: DatabaseExecutor, outbox: OutboxEventRecord): Promise<void> {
  await executor.query(
    `INSERT INTO shared.outbox_events (tenant_id, event_type, payload, occurred_at)
     VALUES ($1, $2, $3::jsonb, $4)`,
    [outbox.tenantId, outbox.eventType, JSON.stringify(outbox.payload) ?? '{}', outbox.occurredAt],
  );
}

/**
 * PostgreSQL adapter for cadences and enrolments.
 *
 * Steps live in `outreach.sequence_steps` and are read with the parent in one
 * statement so a cadence can never be observed with a partially updated step
 * list. Enrolment writes are compare-and-set on `(status, current_step)`.
 */
export class PostgresSequenceRepository implements SequenceRepository {
  constructor(private readonly database: Database) {}

  async findById(tenantId: string, sequenceId: string): Promise<Sequence | undefined> {
    const result = await this.database.query<SequenceRow>(
      `SELECT ${SEQUENCE_COLUMNS}
       FROM outreach.sequences s
       WHERE s.tenant_id = $1 AND s.id = $2
       LIMIT 1`,
      [tenantId, sequenceId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapSequence(row);
  }

  async findByCode(tenantId: string, code: string): Promise<Sequence | undefined> {
    const result = await this.database.query<SequenceRow>(
      `SELECT ${SEQUENCE_COLUMNS}
       FROM outreach.sequences s
       WHERE s.tenant_id = $1 AND s.code = $2
       LIMIT 1`,
      [tenantId, code],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapSequence(row);
  }

  async list(tenantId: string, options: SequenceListOptions): Promise<readonly Sequence[]> {
    const conditions = ['s.tenant_id = $1'];
    const parameters: unknown[] = [tenantId];

    if (options.status !== undefined) {
      parameters.push(options.status);
      conditions.push(`s.status = $${parameters.length}`);
    }
    parameters.push(options.limit);

    const result = await this.database.query<SequenceRow>(
      `SELECT ${SEQUENCE_COLUMNS}
       FROM outreach.sequences s
       WHERE ${conditions.join(' AND ')}
       ORDER BY s.created_at ASC, s.id ASC
       LIMIT $${parameters.length}`,
      parameters,
    );

    return result.rows.map(mapSequence);
  }

  async listActive(tenantId: string): Promise<readonly Sequence[]> {
    const result = await this.database.query<SequenceRow>(
      `SELECT ${SEQUENCE_COLUMNS}
       FROM outreach.sequences s
       WHERE s.tenant_id = $1 AND s.status = 'active'
       ORDER BY s.created_at ASC, s.id ASC`,
      [tenantId],
    );

    return result.rows.map(mapSequence);
  }

  async insert(sequence: Sequence): Promise<Sequence> {
    const snapshot = sequence.toSnapshot();

    try {
      return await this.database.transaction(async (transaction) => {
        await transaction.query(
          `INSERT INTO outreach.sequences (
             id, tenant_id, code, name, status, daily_limit,
             window_start_minute, window_end_minute, window_timezone,
             trigger_min_warmth, trigger_min_qualification, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            snapshot.id,
            snapshot.tenantId,
            snapshot.code,
            snapshot.name,
            snapshot.status,
            snapshot.dailyLimit,
            snapshot.sendingWindow.startMinute,
            snapshot.sendingWindow.endMinute,
            snapshot.sendingWindow.timeZone,
            snapshot.trigger.minWarmth,
            snapshot.trigger.minQualification,
            snapshot.createdAt,
            snapshot.updatedAt,
          ],
        );

        for (const step of snapshot.steps) {
          await transaction.query(
            `INSERT INTO outreach.sequence_steps (
               sequence_id, step_number, tenant_id, channel, template_id, delay_minutes
             )
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [
              snapshot.id,
              step.stepNumber,
              snapshot.tenantId,
              step.channel,
              step.templateId,
              step.delayMinutes,
            ],
          );
        }

        return sequence;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw sequenceCodeTaken(sequence.code);
      }
      throw error;
    }
  }

  async saveStatus(sequence: Sequence): Promise<Sequence | undefined> {
    const result = await this.database.query<SequenceRow>(
      `UPDATE outreach.sequences s
       SET status = $3, updated_at = $4
       WHERE s.id = $1 AND s.tenant_id = $2 AND s.status <> 'archived'
       RETURNING ${SEQUENCE_COLUMNS}`,
      [sequence.id, sequence.tenantId, sequence.status, sequence.updatedAt],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapSequence(row);
  }

  async findEnrollment(
    tenantId: string,
    sequenceId: string,
    leadId: string,
  ): Promise<SequenceEnrollment | undefined> {
    const result = await this.database.query<EnrollmentRow>(
      `SELECT ${ENROLLMENT_COLUMNS}
       FROM outreach.sequence_enrollments
       WHERE tenant_id = $1 AND sequence_id = $2 AND lead_id = $3
       LIMIT 1`,
      [tenantId, sequenceId, leadId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapEnrollment(row);
  }

  async findEnrollmentById(
    tenantId: string,
    enrollmentId: string,
  ): Promise<SequenceEnrollment | undefined> {
    const result = await this.database.query<EnrollmentRow>(
      `SELECT ${ENROLLMENT_COLUMNS}
       FROM outreach.sequence_enrollments
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, enrollmentId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapEnrollment(row);
  }

  async insertEnrollment(
    enrollment: SequenceEnrollment,
    outbox: OutboxEventRecord,
  ): Promise<EnrollmentInsertOutcome> {
    const snapshot = enrollment.toSnapshot();

    return this.database.transaction(async (transaction) => {
      const inserted = await transaction.query<EnrollmentRow>(
        `INSERT INTO outreach.sequence_enrollments (
           id, tenant_id, sequence_id, lead_id, status, current_step,
           next_dispatch_at, enrolled_at, updated_at, stopped_reason
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (tenant_id, sequence_id, lead_id) DO NOTHING
         RETURNING ${ENROLLMENT_COLUMNS}`,
        [
          snapshot.id,
          snapshot.tenantId,
          snapshot.sequenceId,
          snapshot.leadId,
          snapshot.status,
          snapshot.currentStep,
          snapshot.nextDispatchAt,
          snapshot.enrolledAt,
          snapshot.updatedAt,
          snapshot.stoppedReason,
        ],
      );

      const insertedRow = inserted.rows[0];
      if (insertedRow !== undefined) {
        await insertOutbox(transaction, outbox);
        return { status: 'created', enrollment: mapEnrollment(insertedRow) };
      }

      const existing = await transaction.query<EnrollmentRow>(
        `SELECT ${ENROLLMENT_COLUMNS}
         FROM outreach.sequence_enrollments
         WHERE tenant_id = $1 AND sequence_id = $2 AND lead_id = $3
         LIMIT 1`,
        [snapshot.tenantId, snapshot.sequenceId, snapshot.leadId],
      );
      const existingRow = existing.rows[0];
      if (existingRow === undefined) {
        throw sequenceDataCorrupt('enrolment');
      }

      return { status: 'duplicate', enrollment: mapEnrollment(existingRow) };
    });
  }

  async saveEnrollment(
    previous: SequenceEnrollment,
    next: SequenceEnrollment,
    outbox?: OutboxEventRecord,
  ): Promise<SequenceEnrollment | undefined> {
    const before = previous.toSnapshot();
    const after = next.toSnapshot();

    return this.database.transaction(async (transaction) => {
      const result = await transaction.query<EnrollmentRow>(
        `UPDATE outreach.sequence_enrollments
         SET status = $5,
             current_step = $6,
             next_dispatch_at = $7,
             updated_at = $8,
             stopped_reason = $9
         WHERE id = $1 AND tenant_id = $2 AND status = $3 AND current_step = $4
         RETURNING ${ENROLLMENT_COLUMNS}`,
        [
          after.id,
          after.tenantId,
          before.status,
          before.currentStep,
          after.status,
          after.currentStep,
          after.nextDispatchAt,
          after.updatedAt,
          after.stoppedReason,
        ],
      );

      const row = result.rows[0];
      if (row === undefined) {
        return undefined;
      }
      if (outbox !== undefined) {
        await insertOutbox(transaction, outbox);
      }

      return mapEnrollment(row);
    });
  }

  async listDueEnrollments(
    tenantId: string | undefined,
    dueAt: Date,
    limit: number,
  ): Promise<readonly SequenceEnrollment[]> {
    const parameters: unknown[] = [dueAt];
    let tenantFilter = '';
    if (tenantId !== undefined) {
      parameters.push(tenantId);
      tenantFilter = ` AND tenant_id = $${parameters.length}`;
    }
    parameters.push(limit);

    const result = await this.database.query<EnrollmentRow>(
      `SELECT ${ENROLLMENT_COLUMNS}
       FROM outreach.sequence_enrollments
       WHERE status = 'active' AND next_dispatch_at <= $1${tenantFilter}
       ORDER BY next_dispatch_at ASC, id ASC
       LIMIT $${parameters.length}`,
      parameters,
    );

    return result.rows.map(mapEnrollment);
  }

  async listActiveEnrollmentsForLead(
    tenantId: string,
    leadId: string,
  ): Promise<readonly SequenceEnrollment[]> {
    const result = await this.database.query<EnrollmentRow>(
      `SELECT ${ENROLLMENT_COLUMNS}
       FROM outreach.sequence_enrollments
       WHERE tenant_id = $1 AND lead_id = $2 AND status = 'active'
       ORDER BY enrolled_at ASC`,
      [tenantId, leadId],
    );

    return result.rows.map(mapEnrollment);
  }
}
