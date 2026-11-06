import { ProviderDispatchError } from '../../src/modules/outreach/application/ports/messaging-gateway.js';
import type {
  DispatchAcceptance,
  DispatchRequest,
  MessagingGateway,
  SubscriptionChallengeInput,
  VerifiedWebhook,
  WebhookVerificationInput,
} from '../../src/modules/outreach/application/ports/messaging-gateway.js';
import type {
  ClaimedIntegrationEvent,
  EventOutcome,
  InboundEventRecord,
  IntegrationEventRepository,
} from '../../src/modules/outreach/application/ports/integration-event-repository.js';
import type {
  MessageInsertOutcome,
  MessageMutation,
  OutboundMessageRepository,
} from '../../src/modules/outreach/application/ports/outbound-message-repository.js';
import type {
  MessageTemplateRepository,
  TemplateListOptions,
} from '../../src/modules/outreach/application/ports/message-template-repository.js';
import type {
  EnrollmentInsertOutcome,
  SequenceListOptions,
  SequenceRepository,
} from '../../src/modules/outreach/application/ports/sequence-repository.js';
import type {
  DeliveryRepository,
  ProviderEventClaim,
} from '../../src/modules/outreach/application/ports/delivery-repository.js';
import type { OutboxEventRecord } from '../../src/modules/outreach/application/ports/outbox.js';
import type {
  LeadContactRecord,
  LeadDirectory,
} from '../../src/modules/outreach/application/ports/lead-directory.js';
import { sequenceCodeTaken, templateCodeTaken } from '../../src/modules/outreach/domain/errors.js';
import type { Channel } from '../../src/modules/outreach/domain/channel.js';
import type { MessageTemplate } from '../../src/modules/outreach/domain/message-template.js';
import { OutboundMessage } from '../../src/modules/outreach/domain/outbound-message.js';
import type { MessageListOptions } from '../../src/modules/outreach/application/ports/outbound-message-repository.js';
import type { SequenceEnrollment } from '../../src/modules/outreach/domain/enrollment.js';
import type { Sequence } from '../../src/modules/outreach/domain/sequence.js';
import type { Suppression } from '../../src/modules/outreach/domain/suppression.js';
import type {
  TenantVerification,
  TenantVerificationService,
} from '../../src/modules/tenant/index.js';

/**
 * In-memory adapters used by the outreach unit tests.
 *
 * They reproduce the semantics the PostgreSQL adapters guarantee — unique
 * constraints, compare-and-set writes and lease-based claiming — so the
 * application tests exercise real logic instead of mock call expectations.
 */
export class InMemoryTemplateRepository implements MessageTemplateRepository {
  readonly templates = new Map<string, MessageTemplate>();

  async findById(tenantId: string, templateId: string): Promise<MessageTemplate | undefined> {
    const template = this.templates.get(templateId);
    return template?.tenantId === tenantId ? template : undefined;
  }

  async findByCode(tenantId: string, code: string): Promise<MessageTemplate | undefined> {
    return [...this.templates.values()].find(
      (template) => template.tenantId === tenantId && template.code === code,
    );
  }

  async list(tenantId: string, options: TemplateListOptions): Promise<readonly MessageTemplate[]> {
    return [...this.templates.values()]
      .filter((template) => template.tenantId === tenantId)
      .filter((template) => options.channel === undefined || template.channel === options.channel)
      .filter((template) => options.status === undefined || template.status === options.status)
      .slice(0, options.limit);
  }

  async insert(template: MessageTemplate): Promise<MessageTemplate> {
    const existing = await this.findByCode(template.tenantId, template.code);
    if (existing !== undefined) {
      throw templateCodeTaken(template.code);
    }
    this.templates.set(template.id, template);
    return template;
  }

  async update(
    template: MessageTemplate,
    expectedVersion: number,
  ): Promise<MessageTemplate | undefined> {
    const existing = this.templates.get(template.id);
    if (existing?.version !== expectedVersion) {
      return undefined;
    }
    this.templates.set(template.id, template);
    return template;
  }
}

export class InMemorySequenceRepository implements SequenceRepository {
  readonly sequences = new Map<string, Sequence>();
  readonly enrollments = new Map<string, SequenceEnrollment>();

  async findById(tenantId: string, sequenceId: string): Promise<Sequence | undefined> {
    const sequence = this.sequences.get(sequenceId);
    return sequence?.tenantId === tenantId ? sequence : undefined;
  }

  async findByCode(tenantId: string, code: string): Promise<Sequence | undefined> {
    return [...this.sequences.values()].find(
      (sequence) => sequence.tenantId === tenantId && sequence.code === code,
    );
  }

  async list(tenantId: string, options: SequenceListOptions): Promise<readonly Sequence[]> {
    return [...this.sequences.values()]
      .filter((sequence) => sequence.tenantId === tenantId)
      .filter((sequence) => options.status === undefined || sequence.status === options.status)
      .slice(0, options.limit);
  }

  async listActive(tenantId: string): Promise<readonly Sequence[]> {
    return [...this.sequences.values()].filter(
      (sequence) => sequence.tenantId === tenantId && sequence.isActive(),
    );
  }

  async insert(sequence: Sequence): Promise<Sequence> {
    const existing = await this.findByCode(sequence.tenantId, sequence.code);
    if (existing !== undefined) {
      throw sequenceCodeTaken(sequence.code);
    }
    this.sequences.set(sequence.id, sequence);
    return sequence;
  }

  async saveStatus(sequence: Sequence): Promise<Sequence | undefined> {
    const existing = this.sequences.get(sequence.id);
    if (existing === undefined || existing.status === 'archived') {
      return undefined;
    }
    this.sequences.set(sequence.id, sequence);
    return sequence;
  }

  async findEnrollment(
    tenantId: string,
    sequenceId: string,
    leadId: string,
  ): Promise<SequenceEnrollment | undefined> {
    return [...this.enrollments.values()].find(
      (enrollment) =>
        enrollment.tenantId === tenantId &&
        enrollment.sequenceId === sequenceId &&
        enrollment.leadId === leadId,
    );
  }

  async findEnrollmentById(
    tenantId: string,
    enrollmentId: string,
  ): Promise<SequenceEnrollment | undefined> {
    const enrollment = this.enrollments.get(enrollmentId);
    return enrollment?.tenantId === tenantId ? enrollment : undefined;
  }

  async insertEnrollment(
    enrollment: SequenceEnrollment,
    _outbox: OutboxEventRecord,
  ): Promise<EnrollmentInsertOutcome> {
    const existing = await this.findEnrollment(
      enrollment.tenantId,
      enrollment.sequenceId,
      enrollment.leadId,
    );
    if (existing !== undefined) {
      return { status: 'duplicate', enrollment: existing };
    }
    this.enrollments.set(enrollment.id, enrollment);
    return { status: 'created', enrollment };
  }

  async saveEnrollment(
    previous: SequenceEnrollment,
    next: SequenceEnrollment,
    _outbox?: OutboxEventRecord,
  ): Promise<SequenceEnrollment | undefined> {
    const existing = this.enrollments.get(next.id);
    if (existing?.status !== previous.status || existing.currentStep !== previous.currentStep) {
      return undefined;
    }
    this.enrollments.set(next.id, next);
    return next;
  }

  async listDueEnrollments(
    tenantId: string | undefined,
    dueAt: Date,
    limit: number,
  ): Promise<readonly SequenceEnrollment[]> {
    return [...this.enrollments.values()]
      .filter((enrollment) => enrollment.status === 'active')
      .filter((enrollment) => enrollment.nextDispatchAt.getTime() <= dueAt.getTime())
      .filter((enrollment) => tenantId === undefined || enrollment.tenantId === tenantId)
      .slice(0, limit);
  }

  async listActiveEnrollmentsForLead(
    tenantId: string,
    leadId: string,
  ): Promise<readonly SequenceEnrollment[]> {
    return [...this.enrollments.values()].filter(
      (enrollment) =>
        enrollment.tenantId === tenantId &&
        enrollment.leadId === leadId &&
        enrollment.status === 'active',
    );
  }
}

export class InMemoryMessageRepository implements OutboundMessageRepository {
  readonly messages = new Map<string, OutboundMessage>();

  async findById(tenantId: string, messageId: string): Promise<OutboundMessage | undefined> {
    const message = this.messages.get(messageId);
    return message?.tenantId === tenantId ? message : undefined;
  }

  async findByIdempotencyKey(tenantId: string, key: string): Promise<OutboundMessage | undefined> {
    return [...this.messages.values()].find(
      (message) => message.tenantId === tenantId && message.idempotencyKey === key,
    );
  }

  async list(tenantId: string, options: MessageListOptions): Promise<readonly OutboundMessage[]> {
    return [...this.messages.values()]
      .filter((message) => message.tenantId === tenantId)
      .filter((message) => options.status === undefined || message.status === options.status)
      .filter((message) => options.leadId === undefined || message.leadId === options.leadId)
      .filter(
        (message) => options.sequenceId === undefined || message.sequenceId === options.sequenceId,
      )
      .slice(0, options.limit);
  }

  async insert(
    message: OutboundMessage,
    _outbox: OutboxEventRecord,
  ): Promise<MessageInsertOutcome> {
    const existing = await this.findByIdempotencyKey(message.tenantId, message.idempotencyKey);
    if (existing !== undefined) {
      return { status: 'duplicate', message: existing };
    }
    this.messages.set(message.id, message);
    return { status: 'created', message };
  }

  async claimDue(options: {
    tenantId?: string;
    limit: number;
    leaseMs: number;
    now: Date;
  }): Promise<readonly OutboundMessage[]> {
    const due = [...this.messages.values()]
      .filter((message) => options.tenantId === undefined || message.tenantId === options.tenantId)
      .filter((message) => message.status === 'queued')
      .filter((message) => message.scheduledFor.getTime() <= options.now.getTime())
      .filter(
        (message) =>
          message.nextAttemptAt === null ||
          message.nextAttemptAt.getTime() <= options.now.getTime(),
      )
      .filter(
        (message) =>
          message.lockedUntil === null || message.lockedUntil.getTime() < options.now.getTime(),
      )
      .filter((message) => message.attempts < message.maxAttempts)
      .slice(0, options.limit);

    return due.map((message) => {
      const snapshot = message.toSnapshot();
      const claimed = {
        ...snapshot,
        attempts: snapshot.attempts + 1,
        lockedUntil: new Date(options.now.getTime() + options.leaseMs),
        updatedAt: options.now,
      };
      const claimedMessage = OutboundMessage.reconstitute(claimed);
      this.messages.set(claimedMessage.id, claimedMessage);
      return claimedMessage;
    });
  }

  async claimById(
    tenantId: string,
    messageId: string,
    leaseMs: number,
    now: Date,
  ): Promise<OutboundMessage | undefined> {
    const message = await this.findById(tenantId, messageId);
    if (
      message?.status !== 'queued' ||
      message.scheduledFor.getTime() > now.getTime() ||
      message.attempts >= message.maxAttempts ||
      (message.lockedUntil !== null && message.lockedUntil.getTime() >= now.getTime())
    ) {
      return undefined;
    }

    const snapshot = message.toSnapshot();
    const claimedMessage = OutboundMessage.reconstitute({
      ...snapshot,
      attempts: snapshot.attempts + 1,
      lockedUntil: new Date(now.getTime() + leaseMs),
      updatedAt: now,
    });
    this.messages.set(claimedMessage.id, claimedMessage);
    return claimedMessage;
  }

  async save(mutation: MessageMutation): Promise<OutboundMessage | undefined> {
    const existing = this.messages.get(mutation.next.id);
    if (
      existing?.status !== mutation.previous.status ||
      existing.attempts !== mutation.previous.attempts
    ) {
      return undefined;
    }
    this.messages.set(mutation.next.id, mutation.next);
    return mutation.next;
  }

  async defer(input: {
    message: OutboundMessage;
    retryAt: Date;
    reasonCode: string;
    reason: string;
    now: Date;
    outbox?: OutboxEventRecord;
  }): Promise<OutboundMessage | undefined> {
    const existing = this.messages.get(input.message.id);
    if (existing?.status !== input.message.status || existing.attempts !== input.message.attempts) {
      return undefined;
    }

    const snapshot = existing.toSnapshot();
    const deferred = OutboundMessage.reconstitute({
      ...snapshot,
      attempts: Math.max(0, snapshot.attempts - 1),
      lockedUntil: null,
      nextAttemptAt: input.retryAt,
      failureCode: input.reasonCode,
      failureReason: input.reason,
      updatedAt: input.now,
    });
    this.messages.set(deferred.id, deferred);
    return deferred;
  }

  async findByProviderMessageId(
    provider: string,
    providerMessageId: string,
  ): Promise<OutboundMessage | undefined> {
    return [...this.messages.values()].find(
      (message) => message.provider === provider && message.providerMessageId === providerMessageId,
    );
  }

  async findLatestByRecipient(
    channel: string,
    recipient: string,
  ): Promise<OutboundMessage | undefined> {
    return [...this.messages.values()]
      .filter((message) => message.channel === channel && message.recipient === recipient)
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0];
  }

  async cancelQueuedForLead(input: {
    tenantId: string;
    leadId: string;
    reasonCode: string;
    now: Date;
  }): Promise<number> {
    let cancelled = 0;
    for (const [id, message] of this.messages) {
      if (
        message.tenantId === input.tenantId &&
        message.leadId === input.leadId &&
        message.status === 'queued'
      ) {
        this.messages.set(
          id,
          message.markFailed(input.reasonCode, 'The homeowner replied', input.now),
        );
        cancelled += 1;
      }
    }
    return cancelled;
  }

  async countSentSince(
    tenantId: string,
    options: { since: Date; sequenceId?: string },
  ): Promise<number> {
    return [...this.messages.values()].filter(
      (message) =>
        message.tenantId === tenantId &&
        message.sentAt !== null &&
        message.sentAt.getTime() >= options.since.getTime() &&
        ['sent', 'delivered', 'replied'].includes(message.status) &&
        (options.sequenceId === undefined || message.sequenceId === options.sequenceId),
    ).length;
  }
}

export class InMemoryDeliveryRepository implements DeliveryRepository {
  readonly providerEvents = new Set<string>();
  readonly suppressions = new Map<string, Suppression>();

  constructor(private readonly messages: InMemoryMessageRepository) {}

  async claimProviderEvent(claim: ProviderEventClaim): Promise<boolean> {
    const key = `${claim.provider}:${claim.eventId}`;
    if (this.providerEvents.has(key)) {
      return false;
    }
    this.providerEvents.add(key);
    return true;
  }

  async findByProviderMessageId(
    provider: string,
    providerMessageId: string,
  ): Promise<OutboundMessage | undefined> {
    return this.messages.findByProviderMessageId(provider, providerMessageId);
  }

  async findLatestByRecipient(
    channel: string,
    recipient: string,
  ): Promise<OutboundMessage | undefined> {
    return this.messages.findLatestByRecipient(channel, recipient);
  }

  async addSuppression(suppression: Suppression): Promise<boolean> {
    const key = `${suppression.tenantId}:${suppression.channel}:${suppression.recipient}`;
    if (this.suppressions.has(key)) {
      return false;
    }
    this.suppressions.set(key, suppression);
    return true;
  }

  async isSuppressed(tenantId: string, channel: string, recipient: string): Promise<boolean> {
    return this.suppressions.has(`${tenantId}:${channel}:${recipient}`);
  }
}

interface Receipt {
  status: 'processing' | 'failed' | 'processed';
  outcome: EventOutcome | null;
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
}

export class InMemoryIntegrationEventRepository implements IntegrationEventRepository {
  readonly receipts = new Map<string, Receipt>();

  constructor(readonly events: readonly InboundEventRecord[] = []) {}

  async claimPending(input: {
    consumer: string;
    eventTypes: readonly string[];
    limit: number;
    maxAttempts: number;
    now: Date;
  }): Promise<readonly ClaimedIntegrationEvent[]> {
    const claimed: ClaimedIntegrationEvent[] = [];

    for (const event of this.events) {
      if (claimed.length >= input.limit || !input.eventTypes.includes(event.eventType)) {
        continue;
      }

      const receipt = this.receipts.get(event.id);
      if (receipt === undefined) {
        this.receipts.set(event.id, {
          status: 'processing',
          outcome: null,
          attempts: 1,
          nextAttemptAt: null,
          lastError: null,
        });
        claimed.push({ event, attempts: 1 });
        continue;
      }

      if (
        receipt.status === 'failed' &&
        receipt.attempts < input.maxAttempts &&
        receipt.nextAttemptAt !== null &&
        receipt.nextAttemptAt.getTime() <= input.now.getTime()
      ) {
        receipt.attempts += 1;
        receipt.status = 'processing';
        receipt.nextAttemptAt = null;
        receipt.lastError = null;
        claimed.push({ event, attempts: receipt.attempts });
      }
    }

    return claimed;
  }

  async complete(input: {
    consumer: string;
    eventId: string;
    outcome: EventOutcome;
    now: Date;
  }): Promise<void> {
    const receipt = this.receipts.get(input.eventId);
    if (receipt !== undefined) {
      receipt.status = 'processed';
      receipt.outcome = input.outcome;
      receipt.nextAttemptAt = null;
    }
  }

  async fail(input: {
    consumer: string;
    eventId: string;
    error: string;
    retryAt: Date;
    now: Date;
  }): Promise<void> {
    const receipt = this.receipts.get(input.eventId);
    if (receipt !== undefined) {
      receipt.status = 'failed';
      receipt.nextAttemptAt = input.retryAt;
      receipt.lastError = input.error;
    }
  }
}

function providerFor(channel: Channel): string {
  switch (channel) {
    case 'email':
      return 'sendgrid';
    case 'sms':
      return 'twilio';
    case 'whatsapp':
      return 'whatsapp';
  }
}

export class FakeMessagingGateway implements MessagingGateway {
  configuredChannels: readonly Channel[] = ['email', 'sms', 'whatsapp'];
  readonly sent: DispatchRequest[] = [];

  sendBehaviour: (request: DispatchRequest) => Promise<DispatchAcceptance> = (request) =>
    Promise.resolve({
      provider: providerFor(request.channel),
      providerMessageId: `provider-${this.sent.length}`,
      acceptedAt: new Date(),
    });

  webhook: VerifiedWebhook = {
    provider: 'sendgrid',
    eventId: 'event-1',
    deliveries: [],
    suppressions: [],
  };

  challenge: string | undefined;

  send(request: DispatchRequest): Promise<DispatchAcceptance> {
    this.sent.push(request);
    return this.sendBehaviour(request);
  }

  verifyWebhook(_input: WebhookVerificationInput): VerifiedWebhook {
    return this.webhook;
  }

  verifySubscriptionChallenge(_input: SubscriptionChallengeInput): string | undefined {
    return this.challenge;
  }
}

export class FakeTenantVerification implements TenantVerificationService {
  status: TenantVerification['status'] = 'verified';

  verify(tenantId: string): Promise<TenantVerification> {
    return Promise.resolve({ tenantId, status: this.status, checkedAt: new Date() });
  }
}

export class FakeLeadDirectory implements LeadDirectory {
  readonly leads = new Map<string, LeadContactRecord>();

  findLead(tenantId: string, leadId: string): Promise<LeadContactRecord | undefined> {
    const lead = this.leads.get(leadId);
    return Promise.resolve(lead?.tenantId === tenantId ? lead : undefined);
  }
}

export function retryableProviderError(): ProviderDispatchError {
  return new ProviderDispatchError('provider timed out', {
    retryable: true,
    code: 'PROVIDER_TIMEOUT',
  });
}

export function permanentProviderError(): ProviderDispatchError {
  return new ProviderDispatchError('recipient rejected', {
    retryable: false,
    code: 'PROVIDER_REJECTED',
  });
}
