import { sequenceDataCorrupt, invalidSequenceInput } from './errors.js';
import { isUuid } from './identifiers.js';

export const ENROLLMENT_STATUSES = ['active', 'completed', 'stopped'] as const;

export type EnrollmentStatus = (typeof ENROLLMENT_STATUSES)[number];

export interface EnrollmentSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly sequenceId: string;
  readonly leadId: string;
  readonly status: EnrollmentStatus;
  /** The most recently queued step; 1 once the first touch is scheduled. */
  readonly currentStep: number;
  /** When the next step should be queued, not when it should be sent. */
  readonly nextDispatchAt: Date;
  readonly enrolledAt: Date;
  readonly updatedAt: Date;
  readonly stoppedReason: string | null;
}

export interface EnrollLeadInput {
  readonly id: string;
  readonly tenantId: string;
  readonly sequenceId: string;
  readonly leadId: string;
  readonly currentStep: number;
  readonly nextDispatchAt: Date;
  readonly now?: Date;
}

const MAX_STOP_REASON_LENGTH = 200;

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

/**
 * Tracks one lead's progress through one sequence.
 *
 * The unique `(tenant_id, sequence_id, lead_id)` index makes enrolment
 * idempotent: the outbox may deliver the same scored-lead event more than once,
 * but a lead is only ever enrolled in a given sequence a single time.
 */
export class SequenceEnrollment {
  private constructor(private readonly snapshot: EnrollmentSnapshot) {}

  static enroll(input: EnrollLeadInput): SequenceEnrollment {
    if (!isUuid(input.id)) {
      throw invalidSequenceInput('id', 'Enrolment id must be a UUID');
    }
    if (!isUuid(input.tenantId)) {
      throw invalidSequenceInput('tenantId', 'Tenant id must be a UUID');
    }
    if (!isUuid(input.sequenceId)) {
      throw invalidSequenceInput('sequenceId', 'sequenceId must be a UUID');
    }
    if (!isUuid(input.leadId)) {
      throw invalidSequenceInput('leadId', 'leadId must be a UUID');
    }
    if (!Number.isSafeInteger(input.currentStep) || input.currentStep < 1) {
      throw invalidSequenceInput('currentStep', 'currentStep must be a positive integer');
    }
    if (!isValidDate(input.nextDispatchAt)) {
      throw invalidSequenceInput('nextDispatchAt', 'nextDispatchAt must be a valid timestamp');
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalidSequenceInput('updatedAt', 'Enrolment timestamp is invalid');
    }

    return new SequenceEnrollment({
      id: input.id,
      tenantId: input.tenantId,
      sequenceId: input.sequenceId,
      leadId: input.leadId,
      status: 'active',
      currentStep: input.currentStep,
      nextDispatchAt: copyDate(input.nextDispatchAt),
      enrolledAt: copyDate(now),
      updatedAt: copyDate(now),
      stoppedReason: null,
    });
  }

  static reconstitute(snapshot: EnrollmentSnapshot): SequenceEnrollment {
    if (!isUuid(snapshot.id)) {
      throw sequenceDataCorrupt('enrolment.id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw sequenceDataCorrupt('enrolment.tenant_id');
    }
    if (!isUuid(snapshot.sequenceId)) {
      throw sequenceDataCorrupt('enrolment.sequence_id');
    }
    if (!isUuid(snapshot.leadId)) {
      throw sequenceDataCorrupt('enrolment.lead_id');
    }
    if (!(ENROLLMENT_STATUSES as readonly string[]).includes(snapshot.status)) {
      throw sequenceDataCorrupt('enrolment.status');
    }
    if (!Number.isSafeInteger(snapshot.currentStep) || snapshot.currentStep < 1) {
      throw sequenceDataCorrupt('enrolment.current_step');
    }
    if (
      !isValidDate(snapshot.nextDispatchAt) ||
      !isValidDate(snapshot.enrolledAt) ||
      !isValidDate(snapshot.updatedAt)
    ) {
      throw sequenceDataCorrupt('enrolment.timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.enrolledAt.getTime()) {
      throw sequenceDataCorrupt('enrolment.updated_at');
    }
    if (
      snapshot.stoppedReason !== null &&
      (snapshot.stoppedReason.length === 0 ||
        snapshot.stoppedReason.length > MAX_STOP_REASON_LENGTH)
    ) {
      throw sequenceDataCorrupt('enrolment.stopped_reason');
    }

    return new SequenceEnrollment({
      ...snapshot,
      nextDispatchAt: copyDate(snapshot.nextDispatchAt),
      enrolledAt: copyDate(snapshot.enrolledAt),
      updatedAt: copyDate(snapshot.updatedAt),
    });
  }

  get id(): string {
    return this.snapshot.id;
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get sequenceId(): string {
    return this.snapshot.sequenceId;
  }

  get leadId(): string {
    return this.snapshot.leadId;
  }

  get status(): EnrollmentStatus {
    return this.snapshot.status;
  }

  get currentStep(): number {
    return this.snapshot.currentStep;
  }

  get nextDispatchAt(): Date {
    return copyDate(this.snapshot.nextDispatchAt);
  }

  get enrolledAt(): Date {
    return copyDate(this.snapshot.enrolledAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  get stoppedReason(): string | null {
    return this.snapshot.stoppedReason;
  }

  isActive(): boolean {
    return this.snapshot.status === 'active';
  }

  /** Queues the next step and schedules the one after it. */
  advance(
    nextStep: number,
    nextDispatchAt: Date | null,
    now: Date = new Date(),
  ): SequenceEnrollment {
    this.requireActive();
    if (!Number.isSafeInteger(nextStep) || nextStep <= this.snapshot.currentStep) {
      throw invalidSequenceInput('currentStep', 'The next step must move the enrolment forward');
    }
    if (!isValidDate(now)) {
      throw invalidSequenceInput('updatedAt', 'Enrolment timestamp is invalid');
    }

    if (nextDispatchAt === null) {
      // The final step was queued; record it before completing the cadence so
      // the enrolment still documents which touch closed it.
      return new SequenceEnrollment({
        ...this.snapshot,
        status: 'completed',
        currentStep: nextStep,
        updatedAt: copyDate(now),
        stoppedReason: null,
      });
    }
    if (!isValidDate(nextDispatchAt)) {
      throw invalidSequenceInput('nextDispatchAt', 'nextDispatchAt must be a valid timestamp');
    }

    return new SequenceEnrollment({
      ...this.snapshot,
      currentStep: nextStep,
      nextDispatchAt: copyDate(nextDispatchAt),
      updatedAt: copyDate(now),
    });
  }

  /** Pushes the next step without consuming it; used while a cadence is paused. */
  reschedule(nextDispatchAt: Date, now: Date = new Date()): SequenceEnrollment {
    this.requireActive();
    if (!isValidDate(nextDispatchAt)) {
      throw invalidSequenceInput('nextDispatchAt', 'nextDispatchAt must be a valid timestamp');
    }
    if (!isValidDate(now)) {
      throw invalidSequenceInput('updatedAt', 'Enrolment timestamp is invalid');
    }

    return new SequenceEnrollment({
      ...this.snapshot,
      nextDispatchAt: copyDate(nextDispatchAt),
      updatedAt: copyDate(now),
    });
  }

  complete(now: Date = new Date()): SequenceEnrollment {
    if (this.snapshot.status === 'completed') {
      return this;
    }
    this.requireActive();
    if (!isValidDate(now)) {
      throw invalidSequenceInput('updatedAt', 'Enrolment timestamp is invalid');
    }

    return new SequenceEnrollment({
      ...this.snapshot,
      status: 'completed',
      updatedAt: copyDate(now),
      stoppedReason: null,
    });
  }

  /**
   * Ends the cadence. Stopping is idempotent so a duplicate reply webhook or a
   * repeated `unqualified` decision cannot fail.
   */
  stop(reason: string, now: Date = new Date()): SequenceEnrollment {
    // A completed or already-stopped cadence is terminal. Returning the
    // receiver keeps duplicate reply webhooks harmless.
    if (this.snapshot.status !== 'active') {
      return this;
    }
    const normalized = reason.trim();
    if (normalized.length === 0 || normalized.length > MAX_STOP_REASON_LENGTH) {
      throw invalidSequenceInput('reason', 'Stop reason must be 1-200 characters');
    }
    if (!isValidDate(now)) {
      throw invalidSequenceInput('updatedAt', 'Enrolment timestamp is invalid');
    }

    return new SequenceEnrollment({
      ...this.snapshot,
      status: 'stopped',
      updatedAt: copyDate(now),
      stoppedReason: normalized,
    });
  }

  toSnapshot(): EnrollmentSnapshot {
    return {
      ...this.snapshot,
      nextDispatchAt: copyDate(this.snapshot.nextDispatchAt),
      enrolledAt: copyDate(this.snapshot.enrolledAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }

  private requireActive(): void {
    if (this.snapshot.status !== 'active') {
      throw invalidSequenceInput(
        'status',
        `Only an active enrolment can change; this one is ${this.snapshot.status}`,
      );
    }
  }
}
