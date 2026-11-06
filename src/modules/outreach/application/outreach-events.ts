import { z } from 'zod';

/**
 * Integration events published by outreach, plus the inbound contract it
 * consumes.
 *
 * Outbound payloads are written to `shared.outbox_events` in the same
 * transaction as the state change. They deliberately carry identifiers, channel
 * and delivery facts — the message body stays in `outreach.messages` so a relay
 * consumer does not fan PII out to every subscriber.
 */
export const OUTREACH_EVENT_TYPES = {
  messageQueued: 'outreach.message.queued',
  messageSent: 'outreach.message.sent',
  messageDelivered: 'outreach.message.delivered',
  messageFailed: 'outreach.message.failed',
  messageReplied: 'outreach.message.replied',
  leadEnrolled: 'outreach.lead.enrolled',
  sequenceStepScheduled: 'outreach.sequence.step_scheduled',
  sequenceCompleted: 'outreach.sequence.completed',
  sequenceStopped: 'outreach.sequence.stopped',
  recipientSuppressed: 'outreach.recipient.suppressed',
} as const;

export type OutreachEventType = (typeof OUTREACH_EVENT_TYPES)[keyof typeof OUTREACH_EVENT_TYPES];

/** Event published by the ai-engine when a lead has been graded. */
export const LEAD_SCORED_EVENT_TYPE = 'ai-engine.lead.scored' as const;

export const INBOUND_EVENT_TYPES = [LEAD_SCORED_EVENT_TYPE] as const;

const TimestampSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: 'must be an ISO-8601 timestamp',
  });

/**
 * The exact shape outreach accepts from the ai-engine.
 *
 * It is validated rather than trusted: the event is written by another module
 * and may be replayed or malformed after a bad deploy. Unknown keys are dropped
 * so a future producer addition cannot smuggle data into a template.
 */
export const LeadScoredEventPayloadSchema = z.object({
  evaluationId: z.string().uuid(),
  tenantId: z.string().uuid(),
  leadId: z.string().uuid().nullable(),
  score: z.number().int().min(0).max(100),
  confidence: z.number().int().min(0).max(100),
  warmth: z.enum(['hot', 'warm', 'cool', 'cold']),
  qualification: z.enum(['qualified', 'nurture', 'disqualified']),
  propertyType: z.string().min(1).max(80),
  timeline: z.string().min(1).max(40),
  budgetBand: z.string().min(1).max(40),
  configurationVersion: z.number().int().min(0).max(2_147_483_646),
  evaluatedAt: TimestampSchema,
});

export type LeadScoredEventPayload = z.infer<typeof LeadScoredEventPayloadSchema>;

export interface MessageQueuedEventPayload {
  readonly [key: string]: unknown;
  readonly messageId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly channel: string;
  readonly sequenceId: string | null;
  readonly sequenceStep: number | null;
  readonly scheduledFor: string;
}

export interface MessageSentEventPayload {
  readonly [key: string]: unknown;
  readonly messageId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly channel: string;
  readonly sequenceId: string | null;
  readonly sequenceStep: number | null;
  readonly provider: string;
  readonly providerMessageId: string;
  readonly attempts: number;
  readonly sentAt: string;
  readonly speedToLeadMs: number | null;
  readonly withinSpeedToLead: boolean | null;
}

export interface MessageDeliveredEventPayload {
  readonly [key: string]: unknown;
  readonly messageId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly provider: string;
  readonly deliveredAt: string;
}

export interface MessageFailedEventPayload {
  readonly [key: string]: unknown;
  readonly messageId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly channel: string;
  readonly failureCode: string;
  readonly failureReason: string;
  readonly attempts: number;
}

export interface MessageRepliedEventPayload {
  readonly [key: string]: unknown;
  readonly messageId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly channel: string;
  readonly repliedAt: string;
}

export interface LeadEnrolledEventPayload {
  readonly [key: string]: unknown;
  readonly enrollmentId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly sequenceId: string;
  readonly currentStep: number;
  readonly nextDispatchAt: string;
}

export interface SequenceStepScheduledEventPayload {
  readonly [key: string]: unknown;
  readonly enrollmentId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly sequenceId: string;
  readonly currentStep: number;
  readonly messageId: string;
  readonly nextDispatchAt: string | null;
}

export interface SequenceLifecycleEventPayload {
  readonly [key: string]: unknown;
  readonly enrollmentId: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly sequenceId: string;
  readonly reason: string | null;
}

export interface RecipientSuppressedEventPayload {
  readonly [key: string]: unknown;
  readonly tenantId: string;
  readonly channel: string;
  readonly reason: string;
}
