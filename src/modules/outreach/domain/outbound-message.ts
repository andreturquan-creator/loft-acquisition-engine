import {
  applyOptOutNotice,
  channelPolicy,
  isRecipientForChannel,
  normalizeRecipient,
  sanitizeBody,
  sanitizeSubject,
  type Channel,
} from './channel.js';
import { invalidMessageInput, messageDataCorrupt, messageNotDispatchable } from './errors.js';
import { isIdempotencyKey, isProviderMessageId, isUuid } from './identifiers.js';

export const DELIVERY_STATES = ['queued', 'sent', 'delivered', 'failed', 'replied'] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

/** States a provider webhook may report; `sent` is our own dispatch result. */
export type ReceiptState = 'delivered' | 'failed' | 'replied';

export interface DeliveryReceipt {
  readonly provider: string;
  readonly providerMessageId: string;
  readonly state: ReceiptState;
  readonly occurredAt: Date;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
}

export interface OutboundMessageSnapshot {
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
  readonly idempotencyKey: string;
  readonly provider: string | null;
  readonly providerMessageId: string | null;
  /** Approved provider template used for business-initiated WhatsApp messages. */
  readonly providerTemplateName: string | null;
  readonly language: string;
  /** Positional values for the provider template, in declared order. */
  readonly providerParameters: readonly string[];
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly scheduledFor: Date;
  readonly nextAttemptAt: Date | null;
  readonly lockedUntil: Date | null;
  readonly failureCode: string | null;
  readonly failureReason: string | null;
  readonly sentAt: Date | null;
  readonly deliveredAt: Date | null;
  readonly failedAt: Date | null;
  readonly repliedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface QueueMessageInput {
  readonly id: string;
  readonly tenantId: string;
  readonly leadId: string;
  readonly channel: Channel;
  readonly recipient: string;
  readonly subject?: string | null;
  readonly body: string;
  readonly providerTemplateName?: string | null;
  readonly language?: string;
  readonly providerParameters?: readonly string[];
  readonly templateId?: string | null;
  readonly sequenceId?: string | null;
  readonly sequenceStep?: number | null;
  readonly campaignId?: string | null;
  readonly idempotencyKey: string;
  readonly scheduledFor: Date;
  readonly maxAttempts?: number;
  readonly now?: Date;
}

const MAX_ATTEMPTS_CEILING = 10;
const MAX_FAILURE_REASON_LENGTH = 1_000;
const MAX_TRANSITIONAL_STEP = 50;
const MAX_PROVIDER_PARAMETERS = 10;
const MAX_PROVIDER_PARAMETER_LENGTH = 500;
const WHATSAPP_TEMPLATE_NAME_PATTERN = /^[a-z0-9_]{1,512}$/;
const LANGUAGE_PATTERN = /^[a-z]{2}(?:_[A-Z]{2})?$/;

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function copyOptionalDate(value: Date | null): Date | null {
  return value === null ? null : copyDate(value);
}

function requireTimestamp(value: Date, field: string): Date {
  if (!isValidDate(value)) {
    throw invalidMessageInput(field, `${field} must be a valid timestamp`);
  }
  return copyDate(value);
}

function optionalUuid(value: string | null | undefined, field: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isUuid(value)) {
    throw invalidMessageInput(field, `${field} must be a UUID`);
  }
  return value;
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

/**
 * One outbound message and its delivery state machine.
 *
 * The body is rendered and persisted before the message is queued: a template
 * edit must never change what was already promised to a homeowner, and the
 * dispatcher must not need a template (or the database row behind it) to send.
 *
 * Guarantee: at-least-once delivery. A provider timeout cannot be distinguished
 * from a lost response, so a retry reuses the same message id as the provider
 * idempotency key. That is the strongest guarantee an HTTP provider offers.
 */
export class OutboundMessage {
  private constructor(private readonly snapshot: OutboundMessageSnapshot) {}

  static queue(input: QueueMessageInput): OutboundMessage {
    if (!isUuid(input.id)) {
      throw invalidMessageInput('id', 'Message id must be a UUID');
    }
    if (!isUuid(input.tenantId)) {
      throw invalidMessageInput('tenantId', 'Tenant id must be a UUID');
    }
    if (!isUuid(input.leadId)) {
      throw invalidMessageInput('leadId', 'leadId must be a UUID');
    }

    const policy = channelPolicy(input.channel);
    const recipient = normalizeRecipient(input.channel, input.recipient);
    if (!isRecipientForChannel(input.channel, recipient)) {
      throw invalidMessageInput('recipient', 'recipient does not match the channel');
    }

    const subject =
      input.subject === null || input.subject === undefined ? null : sanitizeSubject(input.subject);
    if (policy.requiresSubject && (subject === null || subject.length === 0)) {
      throw invalidMessageInput('subject', `A ${input.channel} message requires a subject`);
    }
    if (!policy.allowsSubject && subject !== null) {
      throw invalidMessageInput('subject', `A ${input.channel} message cannot have a subject`);
    }
    if (subject !== null && subject.length > policy.maxSubjectLength) {
      throw invalidMessageInput(
        'subject',
        `Subject must be at most ${policy.maxSubjectLength} characters`,
      );
    }

    const rendered = sanitizeBody(input.body);
    if (rendered.length === 0) {
      throw invalidMessageInput('body', 'Message body is required');
    }
    const body = applyOptOutNotice(input.channel, rendered);
    if (body.length > policy.maxBodyLength) {
      throw invalidMessageInput(
        'body',
        `Body must be at most ${policy.maxBodyLength} characters for ${input.channel}`,
      );
    }

    if (!isIdempotencyKey(input.idempotencyKey)) {
      throw invalidMessageInput('idempotencyKey', 'idempotencyKey is not valid');
    }

    const providerTemplateName =
      input.providerTemplateName === null || input.providerTemplateName === undefined
        ? null
        : input.providerTemplateName.trim();
    const providerParameters = [...(input.providerParameters ?? [])];
    const language = (input.language ?? 'en').trim();

    if (policy.requiresProviderTemplate) {
      if (
        providerTemplateName === null ||
        !WHATSAPP_TEMPLATE_NAME_PATTERN.test(providerTemplateName)
      ) {
        throw invalidMessageInput(
          'providerTemplateName',
          'WhatsApp messages require an approved provider template name',
        );
      }
      if (!LANGUAGE_PATTERN.test(language)) {
        throw invalidMessageInput('language', 'language must look like en or en_GB');
      }
      if (providerParameters.length > MAX_PROVIDER_PARAMETERS) {
        throw invalidMessageInput(
          'providerParameters',
          `A provider template accepts at most ${MAX_PROVIDER_PARAMETERS} parameters`,
        );
      }
      for (const parameter of providerParameters) {
        if (parameter.trim().length === 0 || parameter.length > MAX_PROVIDER_PARAMETER_LENGTH) {
          throw invalidMessageInput(
            'providerParameters',
            `Each provider parameter must be 1-${MAX_PROVIDER_PARAMETER_LENGTH} characters`,
          );
        }
      }
    } else {
      if (providerTemplateName !== null) {
        throw invalidMessageInput(
          'providerTemplateName',
          `${input.channel} messages do not use a provider template`,
        );
      }
      if (providerParameters.length > 0) {
        throw invalidMessageInput(
          'providerParameters',
          `${input.channel} messages do not use provider parameters`,
        );
      }
    }

    const scheduledFor = requireTimestamp(input.scheduledFor, 'scheduledFor');
    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalidMessageInput('updatedAt', 'Message timestamp is invalid');
    }

    const maxAttempts = input.maxAttempts ?? 5;
    if (
      !Number.isSafeInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > MAX_ATTEMPTS_CEILING
    ) {
      throw invalidMessageInput(
        'maxAttempts',
        `maxAttempts must be an integer between 1 and ${MAX_ATTEMPTS_CEILING}`,
      );
    }

    const sequenceId = optionalUuid(input.sequenceId, 'sequenceId');
    const sequenceStep = input.sequenceStep ?? null;
    if (sequenceStep !== null) {
      if (sequenceId === null) {
        throw invalidMessageInput('sequenceStep', 'sequenceStep requires a sequenceId');
      }
      if (
        !Number.isSafeInteger(sequenceStep) ||
        sequenceStep < 1 ||
        sequenceStep > MAX_TRANSITIONAL_STEP
      ) {
        throw invalidMessageInput('sequenceStep', 'sequenceStep must be a positive integer');
      }
    }

    return new OutboundMessage({
      id: input.id,
      tenantId: input.tenantId,
      leadId: input.leadId,
      channel: input.channel,
      recipient,
      subject,
      body,
      status: 'queued',
      templateId: optionalUuid(input.templateId, 'templateId'),
      sequenceId,
      sequenceStep,
      campaignId: optionalUuid(input.campaignId, 'campaignId'),
      idempotencyKey: input.idempotencyKey,
      provider: null,
      providerMessageId: null,
      providerTemplateName,
      language,
      providerParameters,
      attempts: 0,
      maxAttempts,
      scheduledFor,
      nextAttemptAt: null,
      lockedUntil: null,
      failureCode: null,
      failureReason: null,
      sentAt: null,
      deliveredAt: null,
      failedAt: null,
      repliedAt: null,
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: OutboundMessageSnapshot): OutboundMessage {
    if (!isUuid(snapshot.id)) {
      throw messageDataCorrupt('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw messageDataCorrupt('tenant_id');
    }
    if (!isUuid(snapshot.leadId)) {
      throw messageDataCorrupt('lead_id');
    }
    if (!(DELIVERY_STATES as readonly string[]).includes(snapshot.status)) {
      throw messageDataCorrupt('status');
    }
    if (!isRecipientForChannel(snapshot.channel, snapshot.recipient)) {
      throw messageDataCorrupt('recipient');
    }

    const policy = channelPolicy(snapshot.channel);
    if (snapshot.body.length === 0 || snapshot.body.length > policy.maxBodyLength) {
      throw messageDataCorrupt('body');
    }
    if (snapshot.body !== sanitizeBody(snapshot.body)) {
      throw messageDataCorrupt('body');
    }
    if (policy.requiresSubject && snapshot.subject === null) {
      throw messageDataCorrupt('subject');
    }
    if (!policy.allowsSubject && snapshot.subject !== null) {
      throw messageDataCorrupt('subject');
    }

    if (!isIdempotencyKey(snapshot.idempotencyKey)) {
      throw messageDataCorrupt('idempotency_key');
    }
    if (policy.requiresProviderTemplate) {
      if (
        snapshot.providerTemplateName === null ||
        !WHATSAPP_TEMPLATE_NAME_PATTERN.test(snapshot.providerTemplateName)
      ) {
        throw messageDataCorrupt('provider_template_name');
      }
      if (!LANGUAGE_PATTERN.test(snapshot.language)) {
        throw messageDataCorrupt('language');
      }
      if (
        !Array.isArray(snapshot.providerParameters) ||
        snapshot.providerParameters.length > MAX_PROVIDER_PARAMETERS ||
        snapshot.providerParameters.some(
          (parameter) =>
            typeof parameter !== 'string' ||
            parameter.length === 0 ||
            parameter.length > MAX_PROVIDER_PARAMETER_LENGTH,
        )
      ) {
        throw messageDataCorrupt('provider_parameters');
      }
    } else if (snapshot.providerTemplateName !== null || snapshot.providerParameters.length > 0) {
      throw messageDataCorrupt('provider_template_name');
    }
    if (snapshot.provider !== null && snapshot.provider.length === 0) {
      throw messageDataCorrupt('provider');
    }
    if (snapshot.providerMessageId !== null && !isProviderMessageId(snapshot.providerMessageId)) {
      throw messageDataCorrupt('provider_message_id');
    }
    if (
      !Number.isSafeInteger(snapshot.attempts) ||
      snapshot.attempts < 0 ||
      !Number.isSafeInteger(snapshot.maxAttempts) ||
      snapshot.maxAttempts < 1 ||
      snapshot.maxAttempts > MAX_ATTEMPTS_CEILING ||
      snapshot.attempts > snapshot.maxAttempts
    ) {
      throw messageDataCorrupt('attempts');
    }
    if (!isValidDate(snapshot.scheduledFor)) {
      throw messageDataCorrupt('scheduled_for');
    }
    if (snapshot.nextAttemptAt !== null && !isValidDate(snapshot.nextAttemptAt)) {
      throw messageDataCorrupt('next_attempt_at');
    }
    if (snapshot.lockedUntil !== null && !isValidDate(snapshot.lockedUntil)) {
      throw messageDataCorrupt('locked_until');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw messageDataCorrupt('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw messageDataCorrupt('updated_at');
    }

    return new OutboundMessage({
      ...snapshot,
      scheduledFor: copyDate(snapshot.scheduledFor),
      nextAttemptAt: copyOptionalDate(snapshot.nextAttemptAt),
      lockedUntil: copyOptionalDate(snapshot.lockedUntil),
      sentAt: copyOptionalDate(snapshot.sentAt),
      deliveredAt: copyOptionalDate(snapshot.deliveredAt),
      failedAt: copyOptionalDate(snapshot.failedAt),
      repliedAt: copyOptionalDate(snapshot.repliedAt),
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

  get channel(): Channel {
    return this.snapshot.channel;
  }

  get recipient(): string {
    return this.snapshot.recipient;
  }

  get subject(): string | null {
    return this.snapshot.subject;
  }

  get body(): string {
    return this.snapshot.body;
  }

  get status(): DeliveryState {
    return this.snapshot.status;
  }

  get templateId(): string | null {
    return this.snapshot.templateId;
  }

  get sequenceId(): string | null {
    return this.snapshot.sequenceId;
  }

  get sequenceStep(): number | null {
    return this.snapshot.sequenceStep;
  }

  get campaignId(): string | null {
    return this.snapshot.campaignId;
  }

  get idempotencyKey(): string {
    return this.snapshot.idempotencyKey;
  }

  get provider(): string | null {
    return this.snapshot.provider;
  }

  get providerMessageId(): string | null {
    return this.snapshot.providerMessageId;
  }

  get providerTemplateName(): string | null {
    return this.snapshot.providerTemplateName;
  }

  get language(): string {
    return this.snapshot.language;
  }

  get providerParameters(): readonly string[] {
    return [...this.snapshot.providerParameters];
  }

  get attempts(): number {
    return this.snapshot.attempts;
  }

  get maxAttempts(): number {
    return this.snapshot.maxAttempts;
  }

  get scheduledFor(): Date {
    return copyDate(this.snapshot.scheduledFor);
  }

  get nextAttemptAt(): Date | null {
    return copyOptionalDate(this.snapshot.nextAttemptAt);
  }

  get lockedUntil(): Date | null {
    return copyOptionalDate(this.snapshot.lockedUntil);
  }

  get failureCode(): string | null {
    return this.snapshot.failureCode;
  }

  get failureReason(): string | null {
    return this.snapshot.failureReason;
  }

  get sentAt(): Date | null {
    return copyOptionalDate(this.snapshot.sentAt);
  }

  get deliveredAt(): Date | null {
    return copyOptionalDate(this.snapshot.deliveredAt);
  }

  get failedAt(): Date | null {
    return copyOptionalDate(this.snapshot.failedAt);
  }

  get repliedAt(): Date | null {
    return copyOptionalDate(this.snapshot.repliedAt);
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  /** True when the message can still be attempted within its retry budget. */
  canRetry(): boolean {
    return this.snapshot.attempts < this.snapshot.maxAttempts;
  }

  markSent(input: {
    readonly provider: string;
    readonly providerMessageId: string;
    readonly acceptedAt: Date;
    readonly now?: Date;
  }): OutboundMessage {
    if (this.snapshot.status !== 'queued') {
      throw messageNotDispatchable(this.snapshot.id, this.snapshot.status);
    }
    if (input.provider.length === 0 || input.provider.length > 40) {
      throw invalidMessageInput('provider', 'provider must be 1-40 characters');
    }
    if (!isProviderMessageId(input.providerMessageId)) {
      throw invalidMessageInput('providerMessageId', 'providerMessageId is not valid');
    }
    const acceptedAt = requireTimestamp(input.acceptedAt, 'acceptedAt');
    const now = input.now ?? new Date();

    return this.next({
      status: 'sent',
      provider: input.provider,
      providerMessageId: input.providerMessageId,
      sentAt: acceptedAt,
      nextAttemptAt: null,
      lockedUntil: null,
      failureCode: null,
      failureReason: null,
      updatedAt: now,
    });
  }

  markDelivered(occurredAt: Date, now: Date = new Date()): OutboundMessage {
    if (this.snapshot.status === 'delivered') {
      return this;
    }
    if (this.snapshot.status !== 'sent') {
      throw messageNotDispatchable(this.snapshot.id, this.snapshot.status);
    }

    return this.next({
      status: 'delivered',
      deliveredAt: requireTimestamp(occurredAt, 'occurredAt'),
      updatedAt: now,
    });
  }

  /**
   * A reply is authoritative evidence that the message reached the homeowner,
   * even when the delivery receipt was lost, so a failed message can be
   * promoted to replied.
   */
  markReplied(occurredAt: Date, now: Date = new Date()): OutboundMessage {
    if (this.snapshot.status === 'replied') {
      return this;
    }
    if (
      this.snapshot.status !== 'sent' &&
      this.snapshot.status !== 'delivered' &&
      this.snapshot.status !== 'failed'
    ) {
      throw messageNotDispatchable(this.snapshot.id, this.snapshot.status);
    }

    const at = requireTimestamp(occurredAt, 'occurredAt');
    return this.next({
      status: 'replied',
      repliedAt: at,
      deliveredAt: this.snapshot.deliveredAt ?? at,
      updatedAt: now,
    });
  }

  markFailed(failureCode: string, failureReason: string, now: Date = new Date()): OutboundMessage {
    if (this.snapshot.status === 'failed') {
      return this;
    }
    if (this.snapshot.status !== 'queued' && this.snapshot.status !== 'sent') {
      throw messageNotDispatchable(this.snapshot.id, this.snapshot.status);
    }
    if (failureCode.length === 0 || failureCode.length > 80) {
      throw invalidMessageInput('failureCode', 'failureCode must be 1-80 characters');
    }

    return this.next({
      status: 'failed',
      failedAt: copyDate(now),
      failureCode,
      failureReason: truncate(failureReason, MAX_FAILURE_REASON_LENGTH),
      lockedUntil: null,
      nextAttemptAt: null,
      updatedAt: now,
    });
  }

  /**
   * Returns the message to the queue with a later attempt time. `scheduledFor`
   * keeps the original intent; `nextAttemptAt` records the retry schedule, so
   * an operator can tell a slow retry from a message that was always late.
   */
  releaseForRetry(input: {
    readonly failureCode: string;
    readonly failureReason: string;
    readonly retryAt: Date;
    readonly now?: Date;
  }): OutboundMessage {
    if (this.snapshot.status !== 'queued') {
      throw messageNotDispatchable(this.snapshot.id, this.snapshot.status);
    }
    const retryAt = requireTimestamp(input.retryAt, 'retryAt');
    const now = input.now ?? new Date();
    if (retryAt.getTime() < now.getTime()) {
      throw invalidMessageInput('retryAt', 'retryAt must not be in the past');
    }

    return this.next({
      nextAttemptAt: retryAt,
      lockedUntil: null,
      failureCode: input.failureCode.slice(0, 80),
      failureReason: truncate(input.failureReason, MAX_FAILURE_REASON_LENGTH),
      updatedAt: now,
    });
  }

  /**
   * Applies a provider receipt. Returns `undefined` when the receipt cannot
   * move the state machine (a duplicate or out-of-order webhook), which the
   * caller records as ignored instead of failing the provider's retry.
   */
  applyReceipt(receipt: DeliveryReceipt, now: Date = new Date()): OutboundMessage | undefined {
    if (receipt.providerMessageId !== this.snapshot.providerMessageId) {
      return undefined;
    }
    if (!isValidDate(receipt.occurredAt)) {
      return undefined;
    }

    try {
      switch (receipt.state) {
        case 'delivered': {
          if (this.snapshot.status !== 'sent') {
            return undefined;
          }
          return this.markDelivered(receipt.occurredAt, now);
        }
        case 'replied': {
          if (
            this.snapshot.status !== 'sent' &&
            this.snapshot.status !== 'delivered' &&
            this.snapshot.status !== 'failed'
          ) {
            return undefined;
          }
          return this.markReplied(receipt.occurredAt, now);
        }
        case 'failed': {
          if (this.snapshot.status !== 'sent') {
            return undefined;
          }
          return this.markFailed(
            receipt.failureCode ?? 'PROVIDER_FAILURE',
            receipt.failureReason ?? `Provider reported a ${receipt.state} event`,
            now,
          );
        }
      }
    } catch {
      // A transition rejected by the aggregate is a stale webhook, not a
      // platform failure: the provider must still receive a 2xx.
      return undefined;
    }
  }

  toSnapshot(): OutboundMessageSnapshot {
    return {
      ...this.snapshot,
      providerParameters: [...this.snapshot.providerParameters],
      scheduledFor: copyDate(this.snapshot.scheduledFor),
      nextAttemptAt: copyOptionalDate(this.snapshot.nextAttemptAt),
      lockedUntil: copyOptionalDate(this.snapshot.lockedUntil),
      sentAt: copyOptionalDate(this.snapshot.sentAt),
      deliveredAt: copyOptionalDate(this.snapshot.deliveredAt),
      failedAt: copyOptionalDate(this.snapshot.failedAt),
      repliedAt: copyOptionalDate(this.snapshot.repliedAt),
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }

  private next(changes: Partial<OutboundMessageSnapshot>): OutboundMessage {
    return new OutboundMessage({ ...this.snapshot, ...changes });
  }
}
