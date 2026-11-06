import type { Channel } from '../domain/channel.js';
import type { EnrollmentStatus, SequenceEnrollment } from '../domain/enrollment.js';
import type { MessageTemplate, TemplateStatus } from '../domain/message-template.js';
import type { DeliveryState, OutboundMessage } from '../domain/outbound-message.js';
import type { Sequence, SequenceStatus, SequenceTrigger } from '../domain/sequence.js';
import type { SendingWindow } from '../domain/zoned-time.js';

/**
 * Serializable application DTOs.
 *
 * Aggregates never leave the module; the HTTP adapter and tests consume these
 * projections, so a repository field rename cannot leak through the API.
 */
export interface MessageTemplateView {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly name: string;
  readonly channel: Channel;
  readonly status: TemplateStatus;
  readonly subject: string | null;
  readonly body: string;
  readonly variables: readonly string[];
  readonly providerTemplateName: string | null;
  readonly language: string;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SequenceStepView {
  readonly stepNumber: number;
  readonly channel: Channel;
  readonly templateId: string;
  readonly delayMinutes: number;
}

export interface SendingWindowView {
  readonly startMinute: number;
  readonly endMinute: number;
  readonly timeZone: string;
}

export interface SequenceView {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly name: string;
  readonly status: SequenceStatus;
  readonly dailyLimit: number;
  readonly sendingWindow: SendingWindowView;
  readonly trigger: SequenceTrigger;
  readonly steps: readonly SequenceStepView[];
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface EnrollmentView {
  readonly id: string;
  readonly tenantId: string;
  readonly sequenceId: string;
  readonly leadId: string;
  readonly status: EnrollmentStatus;
  readonly currentStep: number;
  readonly nextDispatchAt: Date;
  readonly enrolledAt: Date;
  readonly updatedAt: Date;
  readonly stoppedReason: string | null;
}

export interface OutboundMessageView {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly channel: Channel;
  readonly recipient: string;
  readonly subject: string | null;
  readonly body: string;
  readonly status: DeliveryState;
  readonly templateId: string | null;
  readonly sequenceId: string | null;
  readonly sequenceStep: number | null;
  readonly campaignId: string | null;
  readonly provider: string | null;
  readonly providerMessageId: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly scheduledFor: Date;
  readonly nextAttemptAt: Date | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly sentAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly failedAt: Date | null;
  readonly repliedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DispatchSummaryView {
  readonly claimed: number;
  readonly sent: number;
  readonly retried: number;
  readonly failed: number;
  readonly deferred: number;
  readonly skipped: number;
}

export interface DeliveryWebhookView {
  readonly provider: string;
  readonly duplicated: boolean;
  readonly processed: number;
  readonly ignored: number;
  readonly suppressed: number;
}

export type DispatchOutcome = 'sent' | 'retried' | 'failed' | 'deferred' | 'skipped';

export function toMessageTemplateView(template: MessageTemplate): MessageTemplateView {
  return {
    id: template.id,
    tenantId: template.tenantId,
    code: template.code,
    name: template.name,
    channel: template.channel,
    status: template.status,
    subject: template.subjectTemplate,
    body: template.bodyTemplate,
    variables: template.variables,
    providerTemplateName: template.providerTemplateName,
    language: template.language,
    version: template.version,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
  };
}

function toSendingWindowView(window: SendingWindow): SendingWindowView {
  return {
    startMinute: window.startMinute,
    endMinute: window.endMinute,
    timeZone: window.timeZone,
  };
}

export function toSequenceView(sequence: Sequence): SequenceView {
  return {
    id: sequence.id,
    tenantId: sequence.tenantId,
    code: sequence.code,
    name: sequence.name,
    status: sequence.status,
    dailyLimit: sequence.dailyLimit,
    sendingWindow: toSendingWindowView(sequence.sendingWindow),
    trigger: sequence.trigger,
    steps: sequence.steps.map((step) => ({
      stepNumber: step.stepNumber,
      channel: step.channel,
      templateId: step.templateId,
      delayMinutes: step.delayMinutes,
    })),
    createdAt: sequence.createdAt,
    updatedAt: sequence.updatedAt,
  };
}

export function toEnrollmentView(enrollment: SequenceEnrollment): EnrollmentView {
  return {
    id: enrollment.id,
    tenantId: enrollment.tenantId,
    sequenceId: enrollment.sequenceId,
    leadId: enrollment.leadId,
    status: enrollment.status,
    currentStep: enrollment.currentStep,
    nextDispatchAt: enrollment.nextDispatchAt,
    enrolledAt: enrollment.enrolledAt,
    updatedAt: enrollment.updatedAt,
    stoppedReason: enrollment.stoppedReason,
  };
}

export function toOutboundMessageView(message: OutboundMessage): OutboundMessageView {
  return {
    id: message.id,
    tenantId: message.tenantId,
    leadId: message.leadId,
    channel: message.channel,
    recipient: message.recipient,
    subject: message.subject,
    body: message.body,
    status: message.status,
    templateId: message.templateId,
    sequenceId: message.sequenceId,
    sequenceStep: message.sequenceStep,
    campaignId: message.campaignId,
    provider: message.provider,
    providerMessageId: message.providerMessageId,
    attempts: message.attempts,
    maxAttempts: message.maxAttempts,
    scheduledFor: message.scheduledFor,
    nextAttemptAt: message.nextAttemptAt,
    failureCode: message.failureCode,
    failureReason: message.failureReason,
    sentAt: message.sentAt,
    deliveredAt: message.deliveredAt,
    failedAt: message.failedAt,
    repliedAt: message.repliedAt,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
}
