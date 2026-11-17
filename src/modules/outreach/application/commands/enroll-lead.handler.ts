import { randomUUID } from 'node:crypto';
import { isAppError, type Logger } from '../../../../shared/index.js';
import { SequenceEnrollment } from '../../domain/enrollment.js';
import {
  isLeadContactableStatus,
  isLeadQualification,
  isLeadWarmth,
  type LeadQualification,
  type LeadWarmth,
} from '../../domain/lead-signals.js';
import { OutboundMessage } from '../../domain/outbound-message.js';
import { nextAllowedDispatch } from '../../domain/sequence-rules.js';
import { leadEnrolledOutbox, messageQueuedOutbox } from '../outbox-factory.js';
import { buildTemplateVariables } from '../personalisation.js';
import type { LeadDirectory } from '../ports/lead-directory.js';
import { recipientForLead } from '../ports/lead-directory.js';
import type { MessageTemplateRepository } from '../ports/message-template-repository.js';
import type { OutboundMessageRepository } from '../ports/outbound-message-repository.js';
import type { SequenceRepository } from '../ports/sequence-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import type { SingleMessageDispatcher } from './dispatch-messages.handler.js';

export interface EnrollLeadCommand {
  readonly leadId: string;
  readonly evaluationId: string;
  readonly score: number;
  readonly warmth: LeadWarmth;
  readonly qualification: LeadQualification;
  readonly propertyType: string;
  readonly timeline: string;
  readonly budgetBand: string;
  readonly triggeredAt: Date;
  /** Optional explicit cadence; when omitted the best matching active one wins. */
  readonly sequenceId?: string | null;
}

export type EnrollLeadOutcome = 'enrolled' | 'duplicate' | 'skipped' | 'no-sequence';

export type EnrollLeadSkipReason =
  | 'tenant-inactive'
  | 'lead-not-found'
  | 'lead-not-contactable'
  | 'outreach-not-approved'
  | 'no-contact-details'
  | 'no-matching-sequence'
  | 'sequence-not-found'
  | 'sequence-not-active'
  | 'sequence-not-matched'
  | 'template-unavailable'
  | 'template-not-renderable';

export interface EnrollLeadResult {
  readonly outcome: EnrollLeadOutcome;
  readonly enrollmentId: string | null;
  readonly messageId: string | null;
  readonly dispatched: boolean;
  readonly reason: EnrollLeadSkipReason | null;
}

export interface EnrollLeadDependencies {
  readonly sequences: SequenceRepository;
  readonly templates: MessageTemplateRepository;
  readonly messages: OutboundMessageRepository;
  readonly leads: LeadDirectory;
  readonly tenantGuard: TenantGuard;
  readonly dispatcher: SingleMessageDispatcher;
  readonly logger: Logger;
  readonly senderName: string;
  readonly maxAttempts: number;
  readonly now?: () => Date;
}

function skipped(reason: EnrollLeadSkipReason): EnrollLeadResult {
  return {
    outcome: 'skipped',
    enrollmentId: null,
    messageId: null,
    dispatched: false,
    reason,
  };
}

/**
 * Reacts to `ai-engine.lead.scored` by enrolling the lead and sending the first
 * touch immediately.
 *
 * Speed-to-lead is the product: the first message is rendered and dispatched in
 * the same pass that consumed the event, so a warm enquiry hears back in
 * seconds. Every skip is reported as a structured reason instead of an
 * exception, because an uncontactable lead is a normal outcome rather than a
 * failure that should retry forever.
 */
export class EnrollLeadHandler {
  private readonly dependencies: EnrollLeadDependencies;
  private readonly now: () => Date;

  constructor(dependencies: EnrollLeadDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => new Date());
  }

  async handle(tenantId: string, command: EnrollLeadCommand): Promise<EnrollLeadResult> {
    if (!isLeadWarmth(command.warmth) || !isLeadQualification(command.qualification)) {
      return skipped('no-matching-sequence');
    }

    const now = this.now();
    const verification = await this.dependencies.tenantGuard.verify(tenantId);
    if (verification.status !== 'verified') {
      return skipped('tenant-inactive');
    }

    const lead = await this.dependencies.leads.findLead(tenantId, command.leadId);
    if (lead?.tenantId !== tenantId) {
      return skipped('lead-not-found');
    }
    if (!isLeadContactableStatus(lead.status)) {
      return skipped('lead-not-contactable');
    }
    if (!lead.outreachApproved) {
      // An unverified public form submission must be cleared by a tenant member
      // before anything is sent to the contact it supplied.
      return skipped('outreach-not-approved');
    }

    const selection = await this.selectSequence(tenantId, command);
    if (selection.reason !== null || selection.sequence === undefined) {
      return skipped(selection.reason ?? 'no-matching-sequence');
    }
    const sequence = selection.sequence;

    const firstStep = sequence.stepAt(1);
    if (firstStep === undefined) {
      return skipped('no-matching-sequence');
    }

    const template = await this.dependencies.templates.findById(tenantId, firstStep.templateId);
    if (
      template === undefined ||
      !template.isSendable() ||
      template.channel !== firstStep.channel
    ) {
      return skipped('template-unavailable');
    }

    const recipient = recipientForLead(firstStep.channel, lead);
    if (recipient === undefined) {
      return skipped('no-contact-details');
    }

    let rendered;
    try {
      rendered = template.render(
        buildTemplateVariables({
          lead,
          senderName: this.dependencies.senderName,
          warmth: command.warmth,
          qualification: command.qualification,
          score: command.score,
          timeline: command.timeline,
          budgetBand: command.budgetBand,
        }),
      );
    } catch (error) {
      if (isAppError(error) && error.statusCode === 400) {
        this.dependencies.logger.warn(
          {
            err: error,
            tenantId,
            leadId: lead.leadId,
            templateId: template.id,
            evaluationId: command.evaluationId,
          },
          'outreach template could not be rendered for this lead',
        );
        return skipped('template-not-renderable');
      }
      throw error;
    }

    const scheduledFor = nextAllowedDispatch(now, firstStep.channel, sequence.sendingWindow);
    const following = sequence.nextStepAfter(1);
    const nextDispatchAt =
      following === undefined
        ? scheduledFor
        : new Date(scheduledFor.getTime() + following.delayMinutes * 60_000);

    const enrollment = SequenceEnrollment.enroll({
      id: randomUUID(),
      tenantId,
      sequenceId: sequence.id,
      leadId: lead.leadId,
      currentStep: 1,
      nextDispatchAt,
      now,
    });

    const insertedEnrollment = await this.dependencies.sequences.insertEnrollment(
      enrollment,
      leadEnrolledOutbox(enrollment, now),
    );
    const current = insertedEnrollment.enrollment;

    const message = OutboundMessage.queue({
      id: randomUUID(),
      tenantId,
      leadId: lead.leadId,
      channel: firstStep.channel,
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
      sequenceStep: 1,
      idempotencyKey: `sequence:${current.id}:1`,
      scheduledFor,
      maxAttempts: this.dependencies.maxAttempts,
      now,
    });

    const insertedMessage = await this.dependencies.messages.insert(
      message,
      messageQueuedOutbox(message, now),
    );

    let dispatched = false;
    if (insertedMessage.message.status === 'queued' && scheduledFor.getTime() <= now.getTime()) {
      const outcome = await this.dependencies.dispatcher.dispatchOne(insertedMessage.message);
      dispatched = outcome === 'sent';
    }

    this.dependencies.logger.info(
      {
        tenantId,
        leadId: lead.leadId,
        sequenceId: sequence.id,
        enrollmentId: current.id,
        messageId: insertedMessage.message.id,
        replayed: insertedEnrollment.status === 'duplicate',
        dispatched,
        warmth: command.warmth,
        qualification: command.qualification,
        speedToLead: dispatched,
      },
      'outreach lead enrolled',
    );

    return {
      outcome: insertedEnrollment.status === 'duplicate' ? 'duplicate' : 'enrolled',
      enrollmentId: current.id,
      messageId: insertedMessage.message.id,
      dispatched,
      reason: null,
    };
  }

  private async selectSequence(
    tenantId: string,
    command: EnrollLeadCommand,
  ): Promise<{
    readonly sequence: Awaited<ReturnType<SequenceRepository['findById']>>;
    readonly reason: EnrollLeadSkipReason | null;
  }> {
    if (command.sequenceId !== null && command.sequenceId !== undefined) {
      const sequence = await this.dependencies.sequences.findById(tenantId, command.sequenceId);
      if (sequence === undefined) {
        return { sequence: undefined, reason: 'sequence-not-found' };
      }
      if (!sequence.isActive()) {
        return { sequence: undefined, reason: 'sequence-not-active' };
      }
      if (!sequence.matches(command.warmth, command.qualification)) {
        return { sequence: undefined, reason: 'sequence-not-matched' };
      }
      return { sequence, reason: null };
    }

    const candidates = await this.dependencies.sequences.listActive(tenantId);
    const match = candidates.find((sequence) =>
      sequence.matches(command.warmth, command.qualification),
    );
    if (match === undefined) {
      return { sequence: undefined, reason: 'no-matching-sequence' };
    }
    return { sequence: match, reason: null };
  }
}
