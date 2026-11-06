import { randomUUID } from 'node:crypto';
import { isAppError, type Logger } from '../../../../shared/index.js';
import type { SequenceEnrollment } from '../../domain/enrollment.js';
import { isLeadContactableStatus } from '../../domain/lead-signals.js';
import { OutboundMessage } from '../../domain/outbound-message.js';
import { nextAllowedDispatch } from '../../domain/sequence-rules.js';

import {
  messageQueuedOutbox,
  sequenceCompletedOutbox,
  sequenceStoppedOutbox,
  sequenceStepScheduledOutbox,
} from '../outbox-factory.js';
import { buildTemplateVariables } from '../personalisation.js';
import type { LeadDirectory } from '../ports/lead-directory.js';
import { recipientForLead } from '../ports/lead-directory.js';
import type { MessageTemplateRepository } from '../ports/message-template-repository.js';
import type { OutboundMessageRepository } from '../ports/outbound-message-repository.js';
import type { SequenceRepository } from '../ports/sequence-repository.js';
import type { TenantGuard } from '../tenant-guard.js';

export interface ProcessDueSequencesDependencies {
  readonly sequences: SequenceRepository;
  readonly templates: MessageTemplateRepository;
  readonly messages: OutboundMessageRepository;
  readonly leads: LeadDirectory;
  readonly tenantGuard: TenantGuard;
  readonly logger: Logger;
  readonly senderName: string;
  readonly maxAttempts: number;
  readonly now?: () => Date;
}

export interface ProcessDueSequencesResult {
  readonly processed: number;
  readonly queued: number;
  readonly completed: number;
  readonly stopped: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface ProcessDueSequencesOptions {
  readonly tenantId?: string;
  readonly limit?: number;
}

const DEFAULT_BATCH_SIZE = 25;
const PAUSED_RECHECK_MS = 60 * 60_000;

function humanReason(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown sequence error';
}

/**
 * Advances enrolled cadences whose next step is due.
 *
 * Enrolment stores *when the next step should be queued*, so this handler owns
 * the delay arithmetic and the next message's identity. Queueing the message
 * before advancing the enrolment means a crash between the two writes produces a
 * duplicate idempotency key on the next tick rather than a skipped touch.
 */
export class ProcessDueSequencesHandler {
  private readonly dependencies: ProcessDueSequencesDependencies;
  private readonly now: () => Date;

  constructor(dependencies: ProcessDueSequencesDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => new Date());
  }

  async handle(options: ProcessDueSequencesOptions = {}): Promise<ProcessDueSequencesResult> {
    const now = this.now();
    const enrollments = await this.dependencies.sequences.listDueEnrollments(
      options.tenantId,
      now,
      options.limit ?? DEFAULT_BATCH_SIZE,
    );

    const result = { processed: 0, queued: 0, completed: 0, stopped: 0, skipped: 0, failed: 0 };

    for (const enrollment of enrollments) {
      result.processed += 1;
      try {
        const outcome = await this.advance(enrollment, now);
        result[outcome] += 1;
      } catch (error) {
        // A configuration error would otherwise retry forever; stop the cadence
        // and leave the reason on the enrolment for an operator to inspect.
        if (isAppError(error) && (error.statusCode === 400 || error.statusCode === 409)) {
          await this.stop(enrollment, 'configuration-error', now);
          result.stopped += 1;
          this.dependencies.logger.warn(
            { err: error, tenantId: enrollment.tenantId, enrollmentId: enrollment.id },
            'outreach sequence stopped because its configuration is invalid',
          );
          continue;
        }

        result.failed += 1;
        this.dependencies.logger.error(
          {
            err: error,
            tenantId: enrollment.tenantId,
            enrollmentId: enrollment.id,
            message: humanReason(error),
          },
          'outreach sequence advance failed',
        );
      }
    }

    if (result.processed > 0) {
      this.dependencies.logger.info({ ...result }, 'outreach sequence tick completed');
    }
    return result;
  }

  private async advance(
    enrollment: SequenceEnrollment,
    now: Date,
  ): Promise<'queued' | 'completed' | 'stopped' | 'skipped'> {
    const verification = await this.dependencies.tenantGuard.verify(enrollment.tenantId);
    if (verification.status !== 'verified') {
      const deferred = enrollment.reschedule(new Date(now.getTime() + PAUSED_RECHECK_MS), now);
      await this.dependencies.sequences.saveEnrollment(enrollment, deferred);
      return 'skipped';
    }

    const sequence = await this.dependencies.sequences.findById(
      enrollment.tenantId,
      enrollment.sequenceId,
    );
    if (sequence === undefined) {
      await this.stop(enrollment, 'sequence-missing', now);
      return 'stopped';
    }

    if (sequence.status === 'paused') {
      const deferred = enrollment.reschedule(new Date(now.getTime() + PAUSED_RECHECK_MS), now);
      await this.dependencies.sequences.saveEnrollment(enrollment, deferred);
      return 'skipped';
    }
    if (!sequence.isActive()) {
      await this.stop(enrollment, `sequence-${sequence.status}`, now);
      return 'stopped';
    }

    const lead = await this.dependencies.leads.findLead(enrollment.tenantId, enrollment.leadId);
    if (lead?.tenantId !== enrollment.tenantId) {
      await this.stop(enrollment, 'lead-not-found', now);
      return 'stopped';
    }
    if (!isLeadContactableStatus(lead.status)) {
      await this.stop(enrollment, 'lead-not-contactable', now);
      return 'stopped';
    }

    const nextStep = sequence.nextStepAfter(enrollment.currentStep);
    if (nextStep === undefined) {
      await this.complete(enrollment, now);
      return 'completed';
    }

    const template = await this.dependencies.templates.findById(
      enrollment.tenantId,
      nextStep.templateId,
    );
    if (template === undefined || !template.isSendable() || template.channel !== nextStep.channel) {
      await this.stop(enrollment, 'template-unavailable', now);
      return 'stopped';
    }

    const recipient = recipientForLead(nextStep.channel, lead);
    if (recipient === undefined) {
      await this.stop(enrollment, 'missing-contact-details', now);
      return 'stopped';
    }

    const rendered = template.render(
      buildTemplateVariables({ lead, senderName: this.dependencies.senderName }),
    );
    const scheduledFor = nextAllowedDispatch(now, nextStep.channel, sequence.sendingWindow);

    const message = OutboundMessage.queue({
      id: randomUUID(),
      tenantId: enrollment.tenantId,
      leadId: enrollment.leadId,
      channel: nextStep.channel,
      recipient,
      subject: rendered.subject,
      body: rendered.body,
      ...(template.providerTemplateName === null
        ? {}
        : {
            providerTemplateName: template.providerTemplateName,
            language: template.language,
            providerParameters: rendered.variables.map((variable) => variable.value),
          }),
      templateId: template.id,
      sequenceId: sequence.id,
      sequenceStep: nextStep.stepNumber,
      idempotencyKey: this.stepKey(enrollment, nextStep.stepNumber),
      scheduledFor,
      maxAttempts: this.dependencies.maxAttempts,
      now,
    });

    const inserted = await this.dependencies.messages.insert(
      message,
      messageQueuedOutbox(message, now),
    );

    const following = sequence.nextStepAfter(nextStep.stepNumber);
    const nextDispatchAt =
      following === undefined
        ? null
        : new Date(scheduledFor.getTime() + following.delayMinutes * 60_000);
    const advanced = enrollment.advance(nextStep.stepNumber, nextDispatchAt, now);

    const saved = await this.dependencies.sequences.saveEnrollment(
      enrollment,
      advanced,
      sequenceStepScheduledOutbox(advanced, inserted.message.id, now),
    );
    if (saved === undefined) {
      return 'skipped';
    }

    return 'queued';
  }

  private stepKey(enrollment: SequenceEnrollment, stepNumber: number): string {
    return `sequence:${enrollment.id}:${stepNumber}`;
  }

  private async complete(enrollment: SequenceEnrollment, now: Date): Promise<void> {
    const completed = enrollment.complete(now);
    if (completed === enrollment) {
      return;
    }
    await this.dependencies.sequences.saveEnrollment(
      enrollment,
      completed,
      sequenceCompletedOutbox(completed, now),
    );
    this.dependencies.logger.info(
      { tenantId: enrollment.tenantId, enrollmentId: enrollment.id },
      'outreach sequence completed',
    );
  }

  private async stop(enrollment: SequenceEnrollment, reason: string, now: Date): Promise<void> {
    const stopped = enrollment.stop(reason, now);
    if (stopped === enrollment) {
      return;
    }
    await this.dependencies.sequences.saveEnrollment(
      enrollment,
      stopped,
      sequenceStoppedOutbox(stopped, reason, now),
    );
    this.dependencies.logger.info(
      { tenantId: enrollment.tenantId, enrollmentId: enrollment.id, reason },
      'outreach sequence stopped',
    );
  }
}
