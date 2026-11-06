import { isChannel, sanitizeSubject, type Channel } from './channel.js';
import { invalidSequenceInput, sequenceArchived, sequenceDataCorrupt } from './errors.js';
import { isOutreachCode, isUuid } from './identifiers.js';
import {
  isLeadQualification,
  isLeadWarmth,
  meetsMinimumQualification,
  meetsMinimumWarmth,
  type LeadQualification,
  type LeadWarmth,
} from './lead-signals.js';
import { DEFAULT_SENDING_WINDOW, MAX_DAILY_LIMIT, MIN_DAILY_LIMIT } from './sequence-rules.js';
import { createSendingWindow, type SendingWindow } from './zoned-time.js';

export const SEQUENCE_STATUSES = ['draft', 'active', 'paused', 'archived'] as const;

export type SequenceStatus = (typeof SEQUENCE_STATUSES)[number];

export const MAX_SEQUENCE_STEPS = 10;
const MAX_STEP_DELAY_MINUTES = 7 * 24 * 60;
const SEQUENCE_NAME_MAX_LENGTH = 120;

export function isSequenceStatus(value: unknown): value is SequenceStatus {
  return typeof value === 'string' && (SEQUENCE_STATUSES as readonly string[]).includes(value);
}

export interface SequenceTrigger {
  /** `null` means every warmth level qualifies. */
  readonly minWarmth: LeadWarmth | null;
  /** `null` means every qualification level qualifies. */
  readonly minQualification: LeadQualification | null;
}

export interface SequenceStepSnapshot {
  readonly stepNumber: number;
  readonly channel: Channel;
  readonly templateId: string;
  /** Minutes after the previous step was queued; zero for the first step. */
  readonly delayMinutes: number;
}

export interface SequenceStepInput {
  readonly channel: Channel;
  readonly templateId: string;
  readonly delayMinutes: number;
}

export interface SequenceSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly name: string;
  readonly status: SequenceStatus;
  readonly dailyLimit: number;
  readonly sendingWindow: SendingWindow;
  readonly trigger: SequenceTrigger;
  readonly steps: readonly SequenceStepSnapshot[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateSequenceInput {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly name: string;
  readonly steps: readonly SequenceStepInput[];
  readonly dailyLimit?: number;
  readonly sendingWindow?: SendingWindow;
  readonly trigger?: SequenceTrigger;
  readonly status?: 'draft' | 'active';
  readonly now?: Date;
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function normalizeCode(value: string): string {
  const code = value.trim().toLowerCase();
  if (!isOutreachCode(code)) {
    throw invalidSequenceInput(
      'code',
      'Sequence code must start with a letter and contain only a-z, 0-9, "_", "." or "-"',
    );
  }
  return code;
}

function normalizeName(value: string): string {
  const name = sanitizeSubject(value);
  if (name.length === 0 || name.length > SEQUENCE_NAME_MAX_LENGTH) {
    throw invalidSequenceInput(
      'name',
      `Sequence name must be between 1 and ${SEQUENCE_NAME_MAX_LENGTH} characters`,
    );
  }
  return name;
}

function normalizeDailyLimit(value: number | undefined): number {
  const limit = value ?? 50;
  if (!Number.isSafeInteger(limit) || limit < MIN_DAILY_LIMIT || limit > MAX_DAILY_LIMIT) {
    throw invalidSequenceInput(
      'dailyLimit',
      `dailyLimit must be an integer between ${MIN_DAILY_LIMIT} and ${MAX_DAILY_LIMIT}`,
    );
  }
  return limit;
}

function normalizeTrigger(trigger: SequenceTrigger | undefined): SequenceTrigger {
  const minWarmth = trigger?.minWarmth ?? null;
  const minQualification = trigger?.minQualification ?? null;
  if (minWarmth !== null && !isLeadWarmth(minWarmth)) {
    throw invalidSequenceInput('trigger.minWarmth', 'trigger.minWarmth is not a warmth level');
  }
  if (minQualification !== null && !isLeadQualification(minQualification)) {
    throw invalidSequenceInput(
      'trigger.minQualification',
      'trigger.minQualification is not a qualification level',
    );
  }
  return { minWarmth, minQualification };
}

function normalizeStep(input: SequenceStepInput, index: number): SequenceStepSnapshot {
  if (!isChannel(input.channel)) {
    throw invalidSequenceInput(`steps.${index}.channel`, 'Step channel is not supported');
  }
  if (!isUuid(input.templateId)) {
    throw invalidSequenceInput(`steps.${index}.templateId`, 'Step templateId must be a UUID');
  }
  if (
    !Number.isSafeInteger(input.delayMinutes) ||
    input.delayMinutes < 0 ||
    input.delayMinutes > MAX_STEP_DELAY_MINUTES
  ) {
    throw invalidSequenceInput(
      `steps.${index}.delayMinutes`,
      `Step delayMinutes must be between 0 and ${MAX_STEP_DELAY_MINUTES}`,
    );
  }

  return {
    stepNumber: index + 1,
    channel: input.channel,
    templateId: input.templateId,
    delayMinutes: input.delayMinutes,
  };
}

function normalizeSteps(steps: readonly SequenceStepInput[]): readonly SequenceStepSnapshot[] {
  if (steps.length === 0) {
    throw invalidSequenceInput('steps', 'A sequence requires at least one step');
  }
  if (steps.length > MAX_SEQUENCE_STEPS) {
    throw invalidSequenceInput(
      'steps',
      `A sequence may contain at most ${MAX_SEQUENCE_STEPS} steps`,
    );
  }
  return steps.map(normalizeStep);
}

/**
 * An ordered outreach cadence for scored leads.
 *
 * The sequence owns eligibility (which leads it may run for), the per-day
 * allowance and the quiet-hours window. Individual messages still obey their
 * channel's rules; the sequence only decides *when* the next touch is due.
 */
export class Sequence {
  private constructor(private readonly snapshot: SequenceSnapshot) {}

  static create(input: CreateSequenceInput): Sequence {
    if (!isUuid(input.id)) {
      throw invalidSequenceInput('id', 'Sequence id must be a UUID');
    }
    if (!isUuid(input.tenantId)) {
      throw invalidSequenceInput('tenantId', 'Tenant id must be a UUID');
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalidSequenceInput('updatedAt', 'Sequence timestamp is invalid');
    }

    const steps = normalizeSteps(input.steps);
    if (steps[0]?.delayMinutes !== 0) {
      // The first touch defines speed-to-lead; deferring it is almost always a
      // configuration mistake and would silently miss the 60-second target.
      throw invalidSequenceInput(
        'steps.0.delayMinutes',
        'The first sequence step must have no delay',
      );
    }

    return new Sequence({
      id: input.id,
      tenantId: input.tenantId,
      code: normalizeCode(input.code),
      name: normalizeName(input.name),
      status: input.status ?? 'draft',
      dailyLimit: normalizeDailyLimit(input.dailyLimit),
      sendingWindow: input.sendingWindow ?? { ...DEFAULT_SENDING_WINDOW },
      trigger: normalizeTrigger(input.trigger),
      steps,
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: SequenceSnapshot): Sequence {
    if (!isUuid(snapshot.id)) {
      throw sequenceDataCorrupt('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw sequenceDataCorrupt('tenant_id');
    }
    if (!isOutreachCode(snapshot.code)) {
      throw sequenceDataCorrupt('code');
    }
    if (
      snapshot.name.length === 0 ||
      snapshot.name.length > SEQUENCE_NAME_MAX_LENGTH ||
      snapshot.name !== sanitizeSubject(snapshot.name)
    ) {
      throw sequenceDataCorrupt('name');
    }
    if (!isSequenceStatus(snapshot.status)) {
      throw sequenceDataCorrupt('status');
    }
    if (
      !Number.isSafeInteger(snapshot.dailyLimit) ||
      snapshot.dailyLimit < MIN_DAILY_LIMIT ||
      snapshot.dailyLimit > MAX_DAILY_LIMIT
    ) {
      throw sequenceDataCorrupt('daily_limit');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw sequenceDataCorrupt('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw sequenceDataCorrupt('updated_at');
    }

    try {
      createSendingWindow(snapshot.sendingWindow);
    } catch {
      throw sequenceDataCorrupt('sending_window');
    }
    normalizeTrigger(snapshot.trigger);

    if (snapshot.steps.length === 0 || snapshot.steps.length > MAX_SEQUENCE_STEPS) {
      throw sequenceDataCorrupt('steps');
    }
    const steps = snapshot.steps.map((step, index) => {
      if (step.stepNumber !== index + 1) {
        throw sequenceDataCorrupt('steps.step_number');
      }
      return normalizeStep(step, index);
    });
    if (steps[0]?.delayMinutes !== 0) {
      throw sequenceDataCorrupt('steps.0.delayMinutes');
    }

    return new Sequence({
      ...snapshot,
      steps,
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

  get code(): string {
    return this.snapshot.code;
  }

  get name(): string {
    return this.snapshot.name;
  }

  get status(): SequenceStatus {
    return this.snapshot.status;
  }

  get dailyLimit(): number {
    return this.snapshot.dailyLimit;
  }

  get sendingWindow(): SendingWindow {
    return { ...this.snapshot.sendingWindow };
  }

  get trigger(): SequenceTrigger {
    return { ...this.snapshot.trigger };
  }

  get steps(): readonly SequenceStepSnapshot[] {
    return this.snapshot.steps.map((step) => ({ ...step }));
  }

  get stepCount(): number {
    return this.snapshot.steps.length;
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  toSnapshot(): SequenceSnapshot {
    return {
      ...this.snapshot,
      steps: this.snapshot.steps.map((step) => ({ ...step })),
      sendingWindow: { ...this.snapshot.sendingWindow },
      trigger: { ...this.snapshot.trigger },
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }

  isActive(): boolean {
    return this.snapshot.status === 'active';
  }

  matches(warmth: LeadWarmth, qualification: LeadQualification): boolean {
    return (
      meetsMinimumWarmth(warmth, this.snapshot.trigger.minWarmth) &&
      meetsMinimumQualification(qualification, this.snapshot.trigger.minQualification)
    );
  }

  stepAt(stepNumber: number): SequenceStepSnapshot | undefined {
    if (!Number.isSafeInteger(stepNumber) || stepNumber < 1) {
      return undefined;
    }
    const step = this.snapshot.steps[stepNumber - 1];
    return step === undefined ? undefined : { ...step };
  }

  nextStepAfter(stepNumber: number): SequenceStepSnapshot | undefined {
    return this.stepAt(stepNumber + 1);
  }

  activate(now: Date = new Date()): Sequence {
    return this.transition('active', now);
  }

  pause(now: Date = new Date()): Sequence {
    return this.transition('paused', now);
  }

  archive(now: Date = new Date()): Sequence {
    return this.transition('archived', now);
  }

  private transition(status: SequenceStatus, now: Date): Sequence {
    if (this.snapshot.status === status) {
      return this;
    }
    if (this.snapshot.status === 'archived') {
      throw sequenceArchived();
    }
    if (!isValidDate(now)) {
      throw invalidSequenceInput('updatedAt', 'Sequence timestamp is invalid');
    }

    return new Sequence({ ...this.snapshot, status, updatedAt: copyDate(now) });
  }
}
