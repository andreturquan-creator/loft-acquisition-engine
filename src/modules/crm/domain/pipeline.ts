import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const PIPELINE_STAGES = [
  'new',
  'contacted',
  'qualified',
  'appointment_booked',
  'quoted',
  'won',
  'lost',
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];

export const OPEN_PIPELINE_STAGES: readonly PipelineStage[] = [
  'new',
  'contacted',
  'qualified',
  'appointment_booked',
  'quoted',
];

/**
 * Commercial stage machine.
 *
 * The journey is deliberately permissive at the start — a homeowner can book a
 * survey on the first call — but strict at the end: `won` and `lost` are
 * terminal, so revenue attributed to a closed deal cannot silently move.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<PipelineStage, readonly PipelineStage[]>> = {
  new: ['contacted', 'qualified', 'appointment_booked', 'quoted', 'won', 'lost'],
  contacted: ['qualified', 'appointment_booked', 'quoted', 'won', 'lost'],
  qualified: ['appointment_booked', 'quoted', 'won', 'lost'],
  appointment_booked: ['quoted', 'won', 'lost'],
  quoted: ['won', 'lost'],
  won: [],
  lost: [],
};

export const PIPELINE_STAGE_LABELS: Readonly<Record<PipelineStage, string>> = {
  new: 'New enquiry',
  contacted: 'Contacted',
  qualified: 'Qualified',
  appointment_booked: 'Survey booked',
  quoted: 'Quoted',
  won: 'Won',
  lost: 'Lost',
};

export const LEAD_SOURCES = ['facebook', 'website', 'manual'] as const;

export type CrmLeadSource = (typeof LEAD_SOURCES)[number];

export interface LeadPipelineSnapshot {
  readonly tenantId: string;
  readonly leadId: string;
  readonly stage: PipelineStage;
  readonly source: CrmLeadSource;
  readonly campaignId: string | null;
  readonly campaignKey: string | null;
  readonly capturedAt: Date;
  readonly stageChangedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ProjectLeadPipelineInput {
  readonly tenantId: string;
  readonly leadId: string;
  readonly source: string;
  readonly campaignId?: string | null;
  readonly campaignKey?: string | null;
  readonly capturedAt: Date;
  readonly now?: Date;
}

export function isPipelineStage(value: unknown): value is PipelineStage {
  return typeof value === 'string' && (PIPELINE_STAGES as readonly string[]).includes(value);
}

export function isCrmLeadSource(value: unknown): value is CrmLeadSource {
  return typeof value === 'string' && (LEAD_SOURCES as readonly string[]).includes(value);
}

function invalid(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_PIPELINE',
    details: { field },
  });
}

function corrupt(field: string): AppError {
  return new AppError(`Stored pipeline has an invalid ${field}`, {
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

function invalidTransition(from: PipelineStage, to: PipelineStage): AppError {
  return new AppError(`A lead cannot move from ${from} to ${to}`, {
    statusCode: 409,
    code: 'INVALID_STAGE_TRANSITION',
    details: { from, to, allowed: ALLOWED_TRANSITIONS[from] },
  });
}

/**
 * Commercial pipeline row for one lead.
 *
 * It carries a copy of the immutable attribution (source and campaign) so the
 * funnel, cost-per-lead and revenue-attribution queries never need to reach
 * back into `discovery.leads`.
 */
export class LeadPipeline {
  private constructor(private readonly snapshot: LeadPipelineSnapshot) {}

  static project(input: ProjectLeadPipelineInput): LeadPipeline {
    if (!isUuid(input.tenantId)) {
      throw invalid('tenantId', 'Tenant id must be a UUID');
    }
    if (!isUuid(input.leadId)) {
      throw invalid('leadId', 'Lead id must be a UUID');
    }
    if (!isCrmLeadSource(input.source)) {
      throw corrupt('source');
    }
    if (!isValidDate(input.capturedAt)) {
      throw invalid('capturedAt', 'Lead capture time is invalid');
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalid('updatedAt', 'Pipeline timestamp is invalid');
    }

    return new LeadPipeline({
      tenantId: input.tenantId,
      leadId: input.leadId,
      stage: 'new',
      source: input.source,
      campaignId: input.campaignId ?? null,
      campaignKey: input.campaignKey ?? null,
      capturedAt: copyDate(input.capturedAt),
      stageChangedAt: copyDate(now),
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: LeadPipelineSnapshot): LeadPipeline {
    if (!isUuid(snapshot.tenantId) || !isUuid(snapshot.leadId)) {
      throw corrupt('identifiers');
    }
    if (!isPipelineStage(snapshot.stage)) {
      throw corrupt('stage');
    }
    if (!isCrmLeadSource(snapshot.source)) {
      throw corrupt('source');
    }
    if (!isValidDate(snapshot.capturedAt) || !isValidDate(snapshot.stageChangedAt)) {
      throw corrupt('timestamp');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw corrupt('timestamp');
    }

    return new LeadPipeline({
      ...snapshot,
      capturedAt: copyDate(snapshot.capturedAt),
      stageChangedAt: copyDate(snapshot.stageChangedAt),
      createdAt: copyDate(snapshot.createdAt),
      updatedAt: copyDate(snapshot.updatedAt),
    });
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get leadId(): string {
    return this.snapshot.leadId;
  }

  get stage(): PipelineStage {
    return this.snapshot.stage;
  }

  get source(): CrmLeadSource {
    return this.snapshot.source;
  }

  get campaignId(): string | null {
    return this.snapshot.campaignId;
  }

  get campaignKey(): string | null {
    return this.snapshot.campaignKey;
  }

  get capturedAt(): Date {
    return copyDate(this.snapshot.capturedAt);
  }

  get stageChangedAt(): Date {
    return copyDate(this.snapshot.stageChangedAt);
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isOpen(): boolean {
    return OPEN_PIPELINE_STAGES.includes(this.snapshot.stage);
  }

  canTransitionTo(to: PipelineStage): boolean {
    return ALLOWED_TRANSITIONS[this.snapshot.stage].includes(to);
  }

  transition(to: PipelineStage, now: Date = new Date()): LeadPipeline {
    if (to === this.snapshot.stage) {
      return this;
    }
    if (!this.canTransitionTo(to)) {
      throw invalidTransition(this.snapshot.stage, to);
    }
    if (!isValidDate(now)) {
      throw invalid('updatedAt', 'Pipeline timestamp is invalid');
    }

    return new LeadPipeline({
      ...this.snapshot,
      stage: to,
      stageChangedAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  toSnapshot(): LeadPipelineSnapshot {
    return {
      ...this.snapshot,
      capturedAt: copyDate(this.snapshot.capturedAt),
      stageChangedAt: copyDate(this.snapshot.stageChangedAt),
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }
}
