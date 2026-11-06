import { isAppError, type Logger } from '../../../../shared/index.js';
import { isLeadContactableStatus } from '../../domain/lead-signals.js';
import type { OutboundMessage } from '../../domain/outbound-message.js';
import {
  nextAllowedDispatch,
  retryDelayMs,
  type RetryPolicy,
} from '../../domain/sequence-rules.js';
import {
  localDateTime,
  nextLocalMinuteTomorrow,
  toInstant,
  type SendingWindow,
} from '../../domain/zoned-time.js';
import { OUTREACH_EVENT_TYPES, type MessageSentEventPayload } from '../outreach-events.js';
import { messageFailedOutbox } from '../outbox-factory.js';
import type { DeliveryRepository } from '../ports/delivery-repository.js';
import type { LeadContactRecord, LeadDirectory } from '../ports/lead-directory.js';
import type { MessagingGateway } from '../ports/messaging-gateway.js';
import { isProviderDispatchError } from '../ports/messaging-gateway.js';
import type { OutboundMessageRepository } from '../ports/outbound-message-repository.js';
import type { OutboxEventRecord } from '../ports/outbox.js';
import type { SequenceRepository } from '../ports/sequence-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import type { DispatchOutcome, DispatchSummaryView } from '../views.js';

/**
 * Sends one message. Implemented by `DispatchDueMessagesHandler` and consumed
 * by the enrolment and manual-follow-up use cases so a freshly queued message
 * leaves within the same request instead of waiting for the next tick.
 */
export interface SingleMessageDispatcher {
  dispatchOne(message: OutboundMessage): Promise<DispatchOutcome>;
}

export interface DispatchDueOptions {
  readonly tenantId?: string;
  readonly limit?: number;
}

export interface DispatchDueMessagesDependencies {
  readonly messages: OutboundMessageRepository;
  readonly sequences: SequenceRepository;
  readonly leads: LeadDirectory;
  readonly deliveries: DeliveryRepository;
  readonly gateway: MessagingGateway;
  readonly tenantGuard: TenantGuard;
  readonly logger: Logger;
  readonly retryPolicy: RetryPolicy;
  readonly leaseMs: number;
  readonly defaultSendingWindow: SendingWindow;
  readonly defaultDailyLimit: number;
  readonly now?: () => Date;
}

interface ProviderFailure {
  readonly retryable: boolean;
  readonly code: string;
  readonly reason: string;
}

const DEFAULT_BATCH_SIZE = 25;
const TENANT_PAUSE_MINUTES = 15;

function startOfLocalDay(instant: Date, timeZone: string): Date {
  const local = localDateTime(instant, timeZone);
  return toInstant(
    { year: local.year, month: local.month, day: local.day, hour: 0, minute: 0 },
    timeZone,
  );
}

function classifyFailure(error: unknown): ProviderFailure {
  if (isProviderDispatchError(error)) {
    return { retryable: error.retryable, code: error.code, reason: error.message };
  }
  if (isAppError(error)) {
    // A misconfigured or disabled channel is operational, not the message's
    // fault: retry it, but the retry budget still bounds the damage.
    return { retryable: error.statusCode >= 500, code: error.code, reason: error.message };
  }
  return {
    retryable: true,
    code: 'PROVIDER_UNKNOWN_ERROR',
    reason: error instanceof Error ? error.message : 'Unknown provider failure',
  };
}

/**
 * Dispatches queued messages with at-least-once semantics.
 *
 * Every step is ordered so the expensive, irreversible provider call happens
 * last: tenant eligibility, suppression, lead state, quiet hours and the daily
 * allowance are checked first. Policy waits use `defer`, which refunds the lease
 * attempt, so a message that waits overnight for the sending window still has
 * its full retry budget.
 */
export class DispatchDueMessagesHandler implements SingleMessageDispatcher {
  private readonly dependencies: DispatchDueMessagesDependencies;
  private readonly now: () => Date;

  private readonly tenantStates = new Map<string, string>();
  private readonly sequenceCache = new Map<
    string,
    Awaited<ReturnType<SequenceRepository['findById']>>
  >();
  private readonly sentToday = new Map<string, number>();

  constructor(dependencies: DispatchDueMessagesDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => new Date());
  }

  async dispatchDue(options: DispatchDueOptions = {}): Promise<DispatchSummaryView> {
    this.resetCaches();
    const now = this.now();
    const claimed = await this.dependencies.messages.claimDue({
      limit: options.limit ?? DEFAULT_BATCH_SIZE,
      leaseMs: this.dependencies.leaseMs,
      now,
      ...(options.tenantId === undefined ? {} : { tenantId: options.tenantId }),
    });

    const counters: Record<DispatchOutcome, number> = {
      sent: 0,
      retried: 0,
      failed: 0,
      deferred: 0,
      skipped: 0,
    };

    for (const message of claimed) {
      const outcome = await this.deliverSafely(message);
      counters[outcome] += 1;
    }

    const summary: DispatchSummaryView = { claimed: claimed.length, ...counters };
    if (summary.claimed > 0) {
      this.dependencies.logger.info({ ...summary }, 'outreach dispatch run completed');
    }
    return summary;
  }

  async dispatchOne(message: OutboundMessage): Promise<DispatchOutcome> {
    this.resetCaches();
    const claimed = await this.dependencies.messages.claimById(
      message.tenantId,
      message.id,
      this.dependencies.leaseMs,
      this.now(),
    );
    if (claimed === undefined) {
      return 'skipped';
    }
    return this.deliverSafely(claimed);
  }

  private resetCaches(): void {
    this.tenantStates.clear();
    this.sequenceCache.clear();
    this.sentToday.clear();
  }

  private async deliverSafely(message: OutboundMessage): Promise<DispatchOutcome> {
    try {
      return await this.deliver(message);
    } catch (error) {
      this.dependencies.logger.error(
        {
          err: error,
          tenantId: message.tenantId,
          messageId: message.id,
          attempts: message.attempts,
        },
        'outreach dispatch failed unexpectedly; the lease will expire and retry',
      );
      return 'skipped';
    }
  }

  private async deliver(message: OutboundMessage): Promise<DispatchOutcome> {
    const now = this.now();

    const tenantStatus = await this.tenantStatus(message.tenantId);
    if (tenantStatus !== 'verified') {
      return this.defer(
        message,
        new Date(now.getTime() + TENANT_PAUSE_MINUTES * 60_000),
        'TENANT_INACTIVE',
        `Tenant is ${tenantStatus}; outreach is paused`,
      );
    }

    if (
      await this.dependencies.deliveries.isSuppressed(
        message.tenantId,
        message.channel,
        message.recipient,
      )
    ) {
      await this.fail(message, 'RECIPIENT_SUPPRESSED', 'Recipient has opted out', now);
      return 'failed';
    }

    const lead = await this.dependencies.leads.findLead(message.tenantId, message.leadId);
    if (lead?.tenantId !== message.tenantId) {
      await this.fail(message, 'LEAD_NOT_FOUND', 'Lead could not be resolved', now);
      return 'failed';
    }
    if (!isLeadContactableStatus(lead.status)) {
      await this.fail(message, 'LEAD_NOT_CONTACTABLE', `Lead status is ${lead.status}`, now);
      return 'failed';
    }

    const sequence =
      message.sequenceId === null
        ? undefined
        : await this.sequence(message.tenantId, message.sequenceId);
    const window = sequence?.sendingWindow ?? this.dependencies.defaultSendingWindow;

    const allowedAt = nextAllowedDispatch(now, message.channel, window);
    if (allowedAt.getTime() > now.getTime()) {
      return this.defer(
        message,
        allowedAt,
        'OUTSIDE_SENDING_WINDOW',
        `Deferred until ${allowedAt.toISOString()} for quiet hours`,
      );
    }

    const dailyLimit = sequence?.dailyLimit ?? this.dependencies.defaultDailyLimit;
    const sentToday = await this.countSentToday(
      message.tenantId,
      message.sequenceId,
      startOfLocalDay(now, window.timeZone),
    );
    if (sentToday >= dailyLimit) {
      return this.defer(
        message,
        nextLocalMinuteTomorrow(now, window.timeZone, window.startMinute),
        'DAILY_LIMIT_REACHED',
        `Daily limit of ${dailyLimit} reached`,
      );
    }

    try {
      const acceptance = await this.dependencies.gateway.send({
        tenantId: message.tenantId,
        messageId: message.id,
        idempotencyKey: message.id,
        channel: message.channel,
        recipient: message.recipient,
        subject: message.subject,
        body: message.body,
        providerTemplate:
          message.providerTemplateName === null
            ? null
            : {
                name: message.providerTemplateName,
                language: message.language,
                parameters: message.providerParameters,
              },
        requestedAt: now,
      });

      const sent = message.markSent({
        provider: acceptance.provider,
        providerMessageId: acceptance.providerMessageId,
        acceptedAt: acceptance.acceptedAt,
        now,
      });
      const saved = await this.dependencies.messages.save({
        previous: message,
        next: sent,
        outbox: this.sentEvent(sent, lead, now),
      });
      if (saved === undefined) {
        this.dependencies.logger.warn(
          { tenantId: message.tenantId, messageId: message.id },
          'outreach message was changed during dispatch; sent state not persisted',
        );
        return 'skipped';
      }

      this.incrementSentToday(message.tenantId, message.sequenceId);
      this.dependencies.logger.info(
        {
          tenantId: message.tenantId,
          messageId: saved.id,
          channel: saved.channel,
          provider: saved.provider,
          attempts: saved.attempts,
        },
        'outreach message sent',
      );
      return 'sent';
    } catch (error) {
      const failure = classifyFailure(error);
      if (failure.retryable && message.canRetry()) {
        const retryAt = new Date(
          now.getTime() + retryDelayMs(message.attempts, this.dependencies.retryPolicy),
        );
        const next = message.releaseForRetry({
          failureCode: failure.code,
          failureReason: failure.reason,
          retryAt,
          now,
        });
        const saved = await this.dependencies.messages.save({ previous: message, next });
        if (saved === undefined) {
          return 'skipped';
        }
        this.dependencies.logger.warn(
          {
            tenantId: message.tenantId,
            messageId: message.id,
            attempts: message.attempts,
            maxAttempts: message.maxAttempts,
            retryAt: retryAt.toISOString(),
            code: failure.code,
          },
          'outreach dispatch failed; scheduled a retry',
        );
        return 'retried';
      }

      await this.fail(message, failure.code, failure.reason, now);
      return 'failed';
    }
  }

  private async defer(
    message: OutboundMessage,
    retryAt: Date,
    reasonCode: string,
    reason: string,
  ): Promise<DispatchOutcome> {
    const saved = await this.dependencies.messages.defer({
      message,
      retryAt,
      reasonCode,
      reason,
      now: this.now(),
    });
    if (saved === undefined) {
      return 'skipped';
    }
    this.dependencies.logger.debug(
      {
        tenantId: message.tenantId,
        messageId: message.id,
        retryAt: retryAt.toISOString(),
        reasonCode,
      },
      'outreach dispatch deferred',
    );
    return 'deferred';
  }

  private async fail(
    message: OutboundMessage,
    failureCode: string,
    failureReason: string,
    now: Date,
  ): Promise<void> {
    const failed = message.markFailed(failureCode, failureReason, now);
    const saved = await this.dependencies.messages.save({
      previous: message,
      next: failed,
      outbox: messageFailedOutbox(failed, now),
    });
    if (saved !== undefined) {
      this.dependencies.logger.warn(
        { tenantId: failed.tenantId, messageId: failed.id, failureCode },
        'outreach message failed permanently',
      );
    }

    // A dead sequence step must not keep scheduling later touches.
    await this.stopCadence(failed.tenantId, failed.leadId, failureCode.toLowerCase(), now);
  }

  private sentEvent(
    message: OutboundMessage,
    lead: LeadContactRecord,
    now: Date,
  ): OutboxEventRecord {
    const sentAt = message.sentAt ?? now;
    const elapsed = sentAt.getTime() - lead.capturedAt.getTime();
    const speedToLeadMs = elapsed >= 0 ? elapsed : null;
    const payload: MessageSentEventPayload = {
      messageId: message.id,
      tenantId: message.tenantId,
      leadId: message.leadId,
      channel: message.channel,
      sequenceId: message.sequenceId,
      sequenceStep: message.sequenceStep,
      provider: message.provider ?? 'unknown',
      providerMessageId: message.providerMessageId ?? 'unknown',
      attempts: message.attempts,
      sentAt: sentAt.toISOString(),
      speedToLeadMs,
      withinSpeedToLead: speedToLeadMs === null ? null : speedToLeadMs <= 60_000,
    };

    return {
      tenantId: message.tenantId,
      eventType: OUTREACH_EVENT_TYPES.messageSent,
      payload,
      occurredAt: now,
    };
  }

  private async stopCadence(
    tenantId: string,
    leadId: string,
    reason: string,
    now: Date,
  ): Promise<void> {
    const enrollments = await this.dependencies.sequences.listActiveEnrollmentsForLead(
      tenantId,
      leadId,
    );
    for (const enrollment of enrollments) {
      const stopped = enrollment.stop(reason, now);
      if (stopped === enrollment) {
        continue;
      }
      await this.dependencies.sequences.saveEnrollment(enrollment, stopped, {
        tenantId,
        eventType: OUTREACH_EVENT_TYPES.sequenceStopped,
        payload: {
          enrollmentId: stopped.id,
          tenantId,
          leadId,
          sequenceId: stopped.sequenceId,
          reason,
        },
        occurredAt: now,
      });
    }
  }

  private async tenantStatus(tenantId: string): Promise<string> {
    const cached = this.tenantStates.get(tenantId);
    if (cached !== undefined) {
      return cached;
    }
    const verification = await this.dependencies.tenantGuard.verify(tenantId);
    this.tenantStates.set(tenantId, verification.status);
    return verification.status;
  }

  private async sequence(
    tenantId: string,
    sequenceId: string,
  ): Promise<Awaited<ReturnType<SequenceRepository['findById']>>> {
    const cached = this.sequenceCache.get(sequenceId);
    if (cached !== undefined) {
      return cached;
    }
    const sequence = await this.dependencies.sequences.findById(tenantId, sequenceId);
    this.sequenceCache.set(sequenceId, sequence);
    return sequence;
  }

  /**
   * Keeps the cached daily counter exact within a batch. Without this, a batch
   * larger than the remaining allowance could overshoot the cap between ticks.
   */
  private incrementSentToday(tenantId: string, sequenceId: string | null): void {
    const key = `${tenantId}:${sequenceId ?? '*'}`;
    this.sentToday.set(key, (this.sentToday.get(key) ?? 0) + 1);
  }

  private async countSentToday(
    tenantId: string,
    sequenceId: string | null,
    since: Date,
  ): Promise<number> {
    const key = `${tenantId}:${sequenceId ?? '*'}`;
    const cached = this.sentToday.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const count = await this.dependencies.messages.countSentSince(tenantId, {
      since,
      ...(sequenceId === null ? {} : { sequenceId }),
    });
    this.sentToday.set(key, count);
    return count;
  }
}
