import type { SequenceEnrollment } from '../../domain/enrollment.js';

import type { Sequence, SequenceStatus } from '../../domain/sequence.js';
import type { OutboxEventRecord } from './outbox.js';

export interface SequenceListOptions {
  readonly status?: SequenceStatus;
  readonly limit: number;
}

export interface EnrollmentInsertOutcome {
  readonly status: 'created' | 'duplicate';
  readonly enrollment: SequenceEnrollment;
}

/**
 * Persistence port for cadences and their enrolments.
 *
 * Enrolment insertion is idempotent through
 * `UNIQUE (tenant_id, sequence_id, lead_id)`, which is what makes a duplicated
 * `ai-engine.lead.scored` event harmless.
 */
export interface SequenceRepository {
  findById(tenantId: string, sequenceId: string): Promise<Sequence | undefined>;
  findByCode(tenantId: string, code: string): Promise<Sequence | undefined>;
  list(tenantId: string, options: SequenceListOptions): Promise<readonly Sequence[]>;

  /** Active sequences ordered by creation time; the caller applies `matches`. */
  listActive(tenantId: string): Promise<readonly Sequence[]>;

  insert(sequence: Sequence): Promise<Sequence>;
  /** Returns `undefined` when the sequence disappeared or was archived concurrently. */
  saveStatus(sequence: Sequence): Promise<Sequence | undefined>;

  findEnrollment(
    tenantId: string,
    sequenceId: string,
    leadId: string,
  ): Promise<SequenceEnrollment | undefined>;
  findEnrollmentById(
    tenantId: string,
    enrollmentId: string,
  ): Promise<SequenceEnrollment | undefined>;
  insertEnrollment(
    enrollment: SequenceEnrollment,
    outbox: OutboxEventRecord,
  ): Promise<EnrollmentInsertOutcome>;
  /** Compare-and-set on `(status, current_step)`; `undefined` means a lost race. */
  saveEnrollment(
    previous: SequenceEnrollment,
    next: SequenceEnrollment,
    outbox?: OutboxEventRecord,
  ): Promise<SequenceEnrollment | undefined>;
  listDueEnrollments(
    tenantId: string | undefined,
    dueAt: Date,
    limit: number,
  ): Promise<readonly SequenceEnrollment[]>;
  listActiveEnrollmentsForLead(
    tenantId: string,
    leadId: string,
  ): Promise<readonly SequenceEnrollment[]>;
}
