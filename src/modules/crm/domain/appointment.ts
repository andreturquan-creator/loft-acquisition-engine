import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const APPOINTMENT_KINDS = [
  'site_survey',
  'design_consultation',
  'callback',
  'other',
] as const;

export type AppointmentKind = (typeof APPOINTMENT_KINDS)[number];

export const APPOINTMENT_STATUSES = ['scheduled', 'completed', 'cancelled', 'no_show'] as const;

export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

export const APPOINTMENT_KIND_LABELS: Readonly<Record<AppointmentKind, string>> = {
  site_survey: 'Site survey',
  design_consultation: 'Design consultation',
  callback: 'Callback',
  other: 'Other',
};

const DEFAULT_DURATION_MINUTES = 60;
const MIN_DURATION_MINUTES = 15;
const MAX_DURATION_MINUTES = 480;

export interface AppointmentSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly kind: AppointmentKind;
  readonly status: AppointmentStatus;
  readonly scheduledFor: Date;
  readonly durationMinutes: number;
  readonly location: string | null;
  readonly notes: string | null;
  readonly assignedUserId: string | null;
  readonly createdBy: string;
  readonly completedAt: Date | null;
  readonly cancelledAt: Date | null;
  readonly cancellationReason: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateAppointmentInput {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly kind?: string;
  readonly scheduledFor: Date;
  readonly durationMinutes?: number;
  readonly location?: string | null;
  readonly notes?: string | null;
  readonly assignedUserId?: string | null;
  readonly createdBy: string;
  readonly now?: Date;
}

export function isAppointmentKind(value: unknown): value is AppointmentKind {
  return typeof value === 'string' && (APPOINTMENT_KINDS as readonly string[]).includes(value);
}

export function isAppointmentStatus(value: unknown): value is AppointmentStatus {
  return typeof value === 'string' && (APPOINTMENT_STATUSES as readonly string[]).includes(value);
}

function invalid(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_APPOINTMENT',
    details: { field },
  });
}

function corrupt(field: string): AppError {
  return new AppError(`Stored appointment has an invalid ${field}`, {
    statusCode: 500,
    code: 'CRM_DATA_CORRUPT',
    details: { field },
  });
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function optionalText(value: string | null | undefined, field: string, max: number): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length > max) {
    throw invalid(field, `${field} must be at most ${max} characters`);
  }
  return normalized;
}

function requiredText(value: string, field: string, max: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0 || normalized.length > max) {
    throw invalid(field, `${field} must be between 1 and ${max} characters`);
  }
  return normalized;
}

function terminal(): AppError {
  return new AppError('A completed, cancelled or missed appointment cannot be changed', {
    statusCode: 409,
    code: 'APPOINTMENT_CLOSED',
  });
}

/**
 * A booked visit or call for a lead.
 *
 * Only a scheduled appointment can move; once it is completed, cancelled or
 * marked as a no-show it is a historical fact. Rescheduling is a change of the
 * scheduled time, not a lifecycle transition.
 */
export class Appointment {
  private constructor(private readonly snapshot: AppointmentSnapshot) {}

  static create(input: CreateAppointmentInput): Appointment {
    if (!isUuid(input.id) || !isUuid(input.tenantId) || !isUuid(input.leadId)) {
      throw invalid('id', 'Appointment, tenant and lead ids must be UUIDs');
    }
    if (!isValidDate(input.scheduledFor)) {
      throw invalid('scheduledFor', 'scheduledFor must be a valid date-time');
    }

    const kind = input.kind === undefined ? 'site_survey' : input.kind.trim().toLowerCase();
    if (!isAppointmentKind(kind)) {
      throw invalid('kind', `kind must be one of: ${APPOINTMENT_KINDS.join(', ')}`);
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalid('updatedAt', 'Appointment timestamp is invalid');
    }

    const duration = input.durationMinutes ?? DEFAULT_DURATION_MINUTES;
    if (
      !Number.isSafeInteger(duration) ||
      duration < MIN_DURATION_MINUTES ||
      duration > MAX_DURATION_MINUTES
    ) {
      throw invalid(
        'durationMinutes',
        `durationMinutes must be between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES}`,
      );
    }

    return new Appointment({
      id: input.id,
      tenantId: input.tenantId,
      leadId: input.leadId,
      kind,
      status: 'scheduled',
      scheduledFor: copyDate(input.scheduledFor),
      durationMinutes: duration,
      location: optionalText(input.location, 'location', 300),
      notes: optionalText(input.notes, 'notes', 2_000),
      assignedUserId: optionalText(input.assignedUserId, 'assignedUserId', 255),
      createdBy: requiredText(input.createdBy, 'createdBy', 255),
      completedAt: null,
      cancelledAt: null,
      cancellationReason: null,
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: AppointmentSnapshot): Appointment {
    if (!isUuid(snapshot.id) || !isUuid(snapshot.tenantId) || !isUuid(snapshot.leadId)) {
      throw corrupt('identifiers');
    }
    if (!isAppointmentKind(snapshot.kind)) {
      throw corrupt('kind');
    }
    if (!isAppointmentStatus(snapshot.status)) {
      throw corrupt('status');
    }
    if (!isValidDate(snapshot.scheduledFor)) {
      throw corrupt('scheduled_for');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw corrupt('timestamp');
    }

    return new Appointment({
      ...snapshot,
      scheduledFor: copyDate(snapshot.scheduledFor),
      completedAt: snapshot.completedAt === null ? null : copyDate(snapshot.completedAt),
      cancelledAt: snapshot.cancelledAt === null ? null : copyDate(snapshot.cancelledAt),
      createdAt: copyDate(snapshot.createdAt),
      updatedAt: copyDate(snapshot.updatedAt),
    });
  }

  get id(): string {
    return this.snapshot.id;
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get leadId(): string {
    return this.snapshot.leadId;
  }

  get kind(): AppointmentKind {
    return this.snapshot.kind;
  }

  get status(): AppointmentStatus {
    return this.snapshot.status;
  }

  get scheduledFor(): Date {
    return copyDate(this.snapshot.scheduledFor);
  }

  get durationMinutes(): number {
    return this.snapshot.durationMinutes;
  }

  get location(): string | null {
    return this.snapshot.location;
  }

  get notes(): string | null {
    return this.snapshot.notes;
  }

  get assignedUserId(): string | null {
    return this.snapshot.assignedUserId;
  }

  get createdBy(): string {
    return this.snapshot.createdBy;
  }

  get completedAt(): Date | null {
    return this.snapshot.completedAt === null ? null : copyDate(this.snapshot.completedAt);
  }

  get cancelledAt(): Date | null {
    return this.snapshot.cancelledAt === null ? null : copyDate(this.snapshot.cancelledAt);
  }

  get cancellationReason(): string | null {
    return this.snapshot.cancellationReason;
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isScheduled(): boolean {
    return this.snapshot.status === 'scheduled';
  }

  complete(now: Date = new Date()): Appointment {
    this.assertScheduled();
    return new Appointment({
      ...this.snapshot,
      status: 'completed',
      completedAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  cancel(reason: string | null | undefined, now: Date = new Date()): Appointment {
    this.assertScheduled();
    return new Appointment({
      ...this.snapshot,
      status: 'cancelled',
      cancelledAt: copyDate(now),
      cancellationReason: optionalText(reason, 'cancellationReason', 500),
      updatedAt: copyDate(now),
    });
  }

  markNoShow(now: Date = new Date()): Appointment {
    this.assertScheduled();
    return new Appointment({
      ...this.snapshot,
      status: 'no_show',
      updatedAt: copyDate(now),
    });
  }

  reschedule(
    scheduledFor: Date,
    durationMinutes: number | undefined,
    now: Date = new Date(),
  ): Appointment {
    this.assertScheduled();
    if (!isValidDate(scheduledFor)) {
      throw invalid('scheduledFor', 'scheduledFor must be a valid date-time');
    }
    const duration = durationMinutes ?? this.snapshot.durationMinutes;
    if (
      !Number.isSafeInteger(duration) ||
      duration < MIN_DURATION_MINUTES ||
      duration > MAX_DURATION_MINUTES
    ) {
      throw invalid(
        'durationMinutes',
        `durationMinutes must be between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES}`,
      );
    }

    return new Appointment({
      ...this.snapshot,
      scheduledFor: copyDate(scheduledFor),
      durationMinutes: duration,
      updatedAt: copyDate(now),
    });
  }

  toSnapshot(): AppointmentSnapshot {
    return {
      ...this.snapshot,
      scheduledFor: copyDate(this.snapshot.scheduledFor),
      completedAt: this.completedAt,
      cancelledAt: this.cancelledAt,
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }

  private assertScheduled(): void {
    if (this.snapshot.status !== 'scheduled') {
      throw terminal();
    }
  }
}
