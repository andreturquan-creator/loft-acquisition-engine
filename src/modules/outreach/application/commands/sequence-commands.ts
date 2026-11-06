import { randomUUID } from 'node:crypto';
import type { Logger } from '../../../../shared/index.js';
import type { Channel } from '../../domain/channel.js';
import {
  invalidSequenceInput,
  sequenceConflict,
  sequenceNotFound,
  templateNotSendable,
} from '../../domain/errors.js';
import type { LeadQualification, LeadWarmth } from '../../domain/lead-signals.js';
import { Sequence } from '../../domain/sequence.js';
import type { SendingWindow } from '../../domain/zoned-time.js';
import type { MessageTemplateRepository } from '../ports/message-template-repository.js';
import type { SequenceRepository } from '../ports/sequence-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toSequenceView, type SequenceView } from '../views.js';

export interface CreateSequenceStepCommand {
  readonly channel: Channel;
  readonly templateId: string;
  readonly delayMinutes: number;
}

export interface CreateSequenceCommand {
  readonly code: string;
  readonly name: string;
  readonly steps: readonly CreateSequenceStepCommand[];
  readonly dailyLimit?: number;
  readonly sendingWindow?: SendingWindow;
  readonly trigger?: {
    readonly minWarmth: LeadWarmth | null;
    readonly minQualification: LeadQualification | null;
  };
  readonly status?: 'draft' | 'active';
}

export type SequenceStatusAction = 'activate' | 'pause' | 'archive';

/**
 * Creates a cadence and proves every referenced template is usable first.
 *
 * Validating templates at write time turns a misconfigured step into an
 * immediate 400 instead of a lead that is silently enrolled into a cadence that
 * can never send.
 */
export class CreateSequenceHandler {
  constructor(
    private readonly sequences: SequenceRepository,
    private readonly templates: MessageTemplateRepository,
    private readonly tenantGuard: TenantGuard,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(tenantId: string, command: CreateSequenceCommand): Promise<SequenceView> {
    await this.tenantGuard.requireActiveTenant(tenantId);

    for (const [index, step] of command.steps.entries()) {
      const template = await this.templates.findById(tenantId, step.templateId);
      if (template === undefined) {
        throw invalidSequenceInput(
          `steps.${index}.templateId`,
          'Sequence step references a template that does not exist',
        );
      }
      if (template.channel !== step.channel) {
        throw invalidSequenceInput(
          `steps.${index}.channel`,
          'Sequence step channel does not match its template',
        );
      }
      if (!template.isSendable()) {
        throw templateNotSendable(template.id, template.status);
      }
    }

    const sequence = Sequence.create({
      id: randomUUID(),
      tenantId,
      code: command.code,
      name: command.name,
      steps: command.steps,
      ...(command.dailyLimit === undefined ? {} : { dailyLimit: command.dailyLimit }),
      ...(command.sendingWindow === undefined ? {} : { sendingWindow: command.sendingWindow }),
      ...(command.trigger === undefined ? {} : { trigger: command.trigger }),
      ...(command.status === undefined ? {} : { status: command.status }),
      now: this.now(),
    });

    const saved = await this.sequences.insert(sequence);
    this.logger.info(
      { tenantId, sequenceId: saved.id, steps: saved.stepCount, status: saved.status },
      'outreach sequence created',
    );

    return toSequenceView(saved);
  }
}

/** Activates, pauses or archives a cadence. Transitions are idempotent. */
export class UpdateSequenceStatusHandler {
  constructor(
    private readonly sequences: SequenceRepository,
    private readonly tenantGuard: TenantGuard,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(
    tenantId: string,
    sequenceId: string,
    action: SequenceStatusAction,
  ): Promise<SequenceView> {
    await this.tenantGuard.requireActiveTenant(tenantId);

    const sequence = await this.sequences.findById(tenantId, sequenceId);
    if (sequence === undefined) {
      throw sequenceNotFound();
    }

    const now = this.now();
    const next = this.transition(sequence, action, now);
    const saved = next === sequence ? sequence : await this.sequences.saveStatus(next);
    if (saved === undefined) {
      throw sequenceConflict();
    }

    this.logger.info(
      { tenantId, sequenceId: saved.id, status: saved.status },
      'outreach sequence status changed',
    );
    return toSequenceView(saved);
  }

  private transition(sequence: Sequence, action: SequenceStatusAction, now: Date): Sequence {
    switch (action) {
      case 'activate':
        return sequence.activate(now);
      case 'pause':
        return sequence.pause(now);
      case 'archive':
        return sequence.archive(now);
    }
  }
}
