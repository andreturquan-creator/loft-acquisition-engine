import type { SequenceEnrollment } from '../domain/enrollment.js';
import type { OutboundMessage } from '../domain/outbound-message.js';
import type { Suppression } from '../domain/suppression.js';
import {
  OUTREACH_EVENT_TYPES,
  type LeadEnrolledEventPayload,
  type MessageDeliveredEventPayload,
  type MessageFailedEventPayload,
  type MessageQueuedEventPayload,
  type MessageRepliedEventPayload,
  type RecipientSuppressedEventPayload,
  type SequenceLifecycleEventPayload,
  type SequenceStepScheduledEventPayload,
} from './outreach-events.js';
import type { OutboxEventRecord } from './ports/outbox.js';

/**
 * Central constructors for outreach's integration events.
 *
 * Building them in one place keeps every published payload shaped like the
 * documented contract and guarantees each row carries a tenant id, so a relay
 * can never fan an event out to the wrong tenant.
 */
export function messageQueuedOutbox(message: OutboundMessage, now: Date): OutboxEventRecord {
  const payload: MessageQueuedEventPayload = {
    messageId: message.id,
    tenantId: message.tenantId,
    leadId: message.leadId,
    channel: message.channel,
    sequenceId: message.sequenceId,
    sequenceStep: message.sequenceStep,
    scheduledFor: message.scheduledFor.toISOString(),
  };

  return {
    tenantId: message.tenantId,
    eventType: OUTREACH_EVENT_TYPES.messageQueued,
    payload,
    occurredAt: now,
  };
}

export function leadEnrolledOutbox(enrollment: SequenceEnrollment, now: Date): OutboxEventRecord {
  const payload: LeadEnrolledEventPayload = {
    enrollmentId: enrollment.id,
    tenantId: enrollment.tenantId,
    leadId: enrollment.leadId,
    sequenceId: enrollment.sequenceId,
    currentStep: enrollment.currentStep,
    nextDispatchAt: enrollment.nextDispatchAt.toISOString(),
  };

  return {
    tenantId: enrollment.tenantId,
    eventType: OUTREACH_EVENT_TYPES.leadEnrolled,
    payload,
    occurredAt: now,
  };
}

export function sequenceStepScheduledOutbox(
  enrollment: SequenceEnrollment,
  messageId: string,
  now: Date,
): OutboxEventRecord {
  const payload: SequenceStepScheduledEventPayload = {
    enrollmentId: enrollment.id,
    tenantId: enrollment.tenantId,
    leadId: enrollment.leadId,
    sequenceId: enrollment.sequenceId,
    currentStep: enrollment.currentStep,
    messageId,
    nextDispatchAt: enrollment.status === 'active' ? enrollment.nextDispatchAt.toISOString() : null,
  };

  return {
    tenantId: enrollment.tenantId,
    eventType: OUTREACH_EVENT_TYPES.sequenceStepScheduled,
    payload,
    occurredAt: now,
  };
}

export function sequenceCompletedOutbox(
  enrollment: SequenceEnrollment,
  now: Date,
): OutboxEventRecord {
  const payload: SequenceLifecycleEventPayload = {
    enrollmentId: enrollment.id,
    tenantId: enrollment.tenantId,
    leadId: enrollment.leadId,
    sequenceId: enrollment.sequenceId,
    reason: null,
  };

  return {
    tenantId: enrollment.tenantId,
    eventType: OUTREACH_EVENT_TYPES.sequenceCompleted,
    payload,
    occurredAt: now,
  };
}

export function sequenceStoppedOutbox(
  enrollment: SequenceEnrollment,
  reason: string,
  now: Date,
): OutboxEventRecord {
  const payload: SequenceLifecycleEventPayload = {
    enrollmentId: enrollment.id,
    tenantId: enrollment.tenantId,
    leadId: enrollment.leadId,
    sequenceId: enrollment.sequenceId,
    reason,
  };

  return {
    tenantId: enrollment.tenantId,
    eventType: OUTREACH_EVENT_TYPES.sequenceStopped,
    payload,
    occurredAt: now,
  };
}

export function messageFailedOutbox(message: OutboundMessage, now: Date): OutboxEventRecord {
  const payload: MessageFailedEventPayload = {
    messageId: message.id,
    tenantId: message.tenantId,
    leadId: message.leadId,
    channel: message.channel,
    failureCode: message.failureCode ?? 'PROVIDER_FAILURE',
    failureReason: message.failureReason ?? 'The message could not be delivered',
    attempts: message.attempts,
  };

  return {
    tenantId: message.tenantId,
    eventType: OUTREACH_EVENT_TYPES.messageFailed,
    payload,
    occurredAt: now,
  };
}

export function messageDeliveredOutbox(message: OutboundMessage, now: Date): OutboxEventRecord {
  const payload: MessageDeliveredEventPayload = {
    messageId: message.id,
    tenantId: message.tenantId,
    leadId: message.leadId,
    provider: message.provider ?? 'unknown',
    deliveredAt: (message.deliveredAt ?? now).toISOString(),
  };

  return {
    tenantId: message.tenantId,
    eventType: OUTREACH_EVENT_TYPES.messageDelivered,
    payload,
    occurredAt: now,
  };
}

export function messageRepliedOutbox(message: OutboundMessage, now: Date): OutboxEventRecord {
  const payload: MessageRepliedEventPayload = {
    messageId: message.id,
    tenantId: message.tenantId,
    leadId: message.leadId,
    channel: message.channel,
    repliedAt: (message.repliedAt ?? now).toISOString(),
  };

  return {
    tenantId: message.tenantId,
    eventType: OUTREACH_EVENT_TYPES.messageReplied,
    payload,
    occurredAt: now,
  };
}

export function recipientSuppressedOutbox(
  tenantId: string,
  suppression: Suppression,
  now: Date,
): OutboxEventRecord {
  const payload: RecipientSuppressedEventPayload = {
    tenantId,
    channel: suppression.channel,
    reason: suppression.reason,
  };

  return {
    tenantId,
    eventType: OUTREACH_EVENT_TYPES.recipientSuppressed,
    payload,
    occurredAt: now,
  };
}
