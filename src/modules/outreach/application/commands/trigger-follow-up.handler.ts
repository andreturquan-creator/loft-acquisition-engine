import { randomUUID } from 'node:crypto';
import type { Logger } from '../../../../shared/index.js';
import type { Channel } from '../../domain/channel.js';
import {
  dailyDispatchLimitReached,
  idempotencyKeyReused,
  invalidMessageInput,
  leadNotContactable,
  leadNotFound,
  templateChannelMismatch,
  templateNotSendable,
  templateNotFound,
} from '../../domain/errors.js';
import { isLeadContactableStatus } from '../../domain/lead-signals.js';
import { OutboundMessage } from '../../domain/outbound-message.js';
import { renderTemplate } from '../../domain/rendering.js';
import { nextAllowedDispatch } from '../../domain/sequence-rules.js';
import { localDateTime, toInstant, type SendingWindow } from '../../domain/zoned-time.js';
import { messageQueuedOutbox } from '../outbox-factory.js';
import { buildTemplateVariables } from '../personalisation.js';
import type { LeadDirectory } from '../ports/lead-directory.js';
import { recipientForLead } from '../ports/lead-directory.js';
import type { MessageTemplateRepository } from '../ports/message-template-repository.js';
import type { OutboundMessageRepository } from '../ports/outbound-message-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toOutboundMessageView, type OutboundMessageView } from '../views.js';
import type { SingleMessageDispatcher } from './dispatch-messages.handler.js';

export interface TriggerFollowUpCommand {
  readonly leadId: string;
  readonly templateId?: string | null;
  readonly channel?: Channel | null;
  readonly subject?: string | null;
  readonly body?: string | null;
  readonly variables?: Readonly<Record<string, string>>;
  /** ISO timestamp; defaults to the next allowed sending instant. */
  readonly scheduledFor?: string | null;
  readonly idempotencyKey?: string | null;
}

export interface TriggerFollowUpResult {
  readonly message: OutboundMessageView;
  readonly dispatched: boolean;
  readonly replayed: boolean;
}

export interface TriggerFollowUpDependencies {
  readonly templates: MessageTemplateRepository;
  readonly messages: OutboundMessageRepository;
  readonly leads: LeadDirectory;
  readonly tenantGuard: TenantGuard;
  readonly dispatcher: SingleMessageDispatcher;
  readonly logger: Logger;
  readonly senderName: string;
  readonly defaultSendingWindow: SendingWindow;
  readonly defaultDailyLimit: number;
  readonly maxAttempts: number;
  readonly now?: () => Date;
}

function startOfLocalDay(instant: Date, timeZone: string): Date {
  const local = localDateTime(instant, timeZone);
  return toInstant(
    { year: local.year, month: local.month, day: local.day, hour: 0, minute: 0 },
    timeZone,
  );
}

/**
 * Sends a one-off follow-up to a lead, either from an approved template or from
 * inline copy supplied by an operator.
 *
 * The message is rendered and persisted before dispatch, so the audit trail
 * shows exactly what was sent even if the template is edited seconds later.
 * An `Idempotency-Key` makes a retried request return the original message, and
 * reusing a key with different copy is rejected instead of silently sending
 * something the operator did not review.
 */
export class TriggerFollowUpHandler {
  private readonly dependencies: TriggerFollowUpDependencies;
  private readonly now: () => Date;

  constructor(dependencies: TriggerFollowUpDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => new Date());
  }

  async handle(tenantId: string, command: TriggerFollowUpCommand): Promise<TriggerFollowUpResult> {
    await this.dependencies.tenantGuard.requireActiveTenant(tenantId);

    const lead = await this.dependencies.leads.findLead(tenantId, command.leadId);
    if (lead?.tenantId !== tenantId) {
      throw leadNotFound();
    }

    const template =
      command.templateId === null || command.templateId === undefined
        ? undefined
        : await this.dependencies.templates.findById(tenantId, command.templateId);
    if (command.templateId !== null && command.templateId !== undefined && template === undefined) {
      throw templateNotFound();
    }

    if (
      template !== undefined &&
      ((command.body !== null && command.body !== undefined) ||
        (command.subject !== null && command.subject !== undefined))
    ) {
      throw invalidMessageInput(
        'templateId',
        'Provide either templateId or inline subject/body, not both',
      );
    }

    const channel = this.resolveChannel(command, template?.channel);
    if (!isLeadContactableStatus(lead.status)) {
      throw leadNotContactable(lead.status, channel);
    }

    const recipient = recipientForLead(channel, lead);
    if (recipient === undefined) {
      throw leadNotContactable(lead.status, channel);
    }

    const values = buildTemplateVariables({
      lead,
      senderName: this.dependencies.senderName,
      ...(command.variables === undefined ? {} : { extra: command.variables }),
    });

    const content = this.resolveContent(command, template, values);
    const now = this.now();
    const scheduledFor = this.resolveSchedule(command, channel, now);
    const idempotencyKey = command.idempotencyKey ?? `manual:${randomUUID()}`;

    const maxAttempts = this.dependencies.maxAttempts;
    const message = OutboundMessage.queue({
      id: randomUUID(),
      tenantId,
      leadId: lead.leadId,
      channel,
      recipient,
      subject: content.subject,
      body: content.body,
      ...(content.providerTemplateName === null
        ? {}
        : {
            providerTemplateName: content.providerTemplateName,
            language: content.language,
            providerParameters: content.providerParameters,
          }),
      ...(template === undefined ? {} : { templateId: template.id }),
      idempotencyKey,
      scheduledFor,
      maxAttempts,
      now,
    });

    if (command.idempotencyKey !== null && command.idempotencyKey !== undefined) {
      const existing = await this.dependencies.messages.findByIdempotencyKey(
        tenantId,
        command.idempotencyKey,
      );
      if (existing !== undefined) {
        this.assertSameContent(existing, message);
        return {
          message: toOutboundMessageView(existing),
          dispatched: existing.status !== 'queued',
          replayed: true,
        };
      }
    }

    const dueNow = scheduledFor.getTime() <= now.getTime();
    if (dueNow) {
      const sentToday = await this.dependencies.messages.countSentSince(tenantId, {
        since: startOfLocalDay(now, this.dependencies.defaultSendingWindow.timeZone),
      });
      if (sentToday >= this.dependencies.defaultDailyLimit) {
        throw dailyDispatchLimitReached(this.dependencies.defaultDailyLimit);
      }
    }

    const inserted = await this.dependencies.messages.insert(
      message,
      messageQueuedOutbox(message, now),
    );
    if (inserted.status === 'duplicate') {
      this.assertSameContent(inserted.message, message);
      return {
        message: toOutboundMessageView(inserted.message),
        dispatched: inserted.message.status !== 'queued',
        replayed: true,
      };
    }

    let dispatched = false;
    if (dueNow) {
      const outcome = await this.dependencies.dispatcher.dispatchOne(inserted.message);
      dispatched = outcome === 'sent';
    }

    this.dependencies.logger.info(
      {
        tenantId,
        leadId: lead.leadId,
        messageId: inserted.message.id,
        channel,
        templateId: template?.id ?? null,
        dispatched,
        scheduledFor: scheduledFor.toISOString(),
      },
      'outreach manual follow-up queued',
    );

    // The dispatcher persists a new state; return the stored row so the caller
    // sees the actual outcome rather than the pre-dispatch snapshot.
    const finalMessage = dueNow
      ? ((await this.dependencies.messages.findById(tenantId, inserted.message.id)) ??
        inserted.message)
      : inserted.message;

    return {
      message: toOutboundMessageView(finalMessage),
      dispatched,
      replayed: false,
    };
  }

  private resolveChannel(command: TriggerFollowUpCommand, templateChannel?: Channel): Channel {
    if (templateChannel !== undefined) {
      if (
        command.channel !== null &&
        command.channel !== undefined &&
        command.channel !== templateChannel
      ) {
        throw templateChannelMismatch(templateChannel, command.channel);
      }
      return templateChannel;
    }

    if (command.channel === null || command.channel === undefined) {
      throw invalidMessageInput('channel', 'channel is required when no templateId is supplied');
    }
    return command.channel;
  }

  private resolveContent(
    command: TriggerFollowUpCommand,
    template: Awaited<ReturnType<MessageTemplateRepository['findById']>>,
    values: Readonly<Record<string, string>>,
  ): {
    readonly subject: string | null;
    readonly body: string;
    readonly providerTemplateName: string | null;
    readonly language: string;
    readonly providerParameters: readonly string[];
  } {
    if (template !== undefined) {
      if (!template.isSendable()) {
        throw templateNotSendable(template.id, template.status);
      }
      const rendered = template.render(values);
      return {
        subject: rendered.subject,
        body: rendered.body,
        providerTemplateName: template.providerTemplateName,
        language: template.language,
        providerParameters: rendered.variables.map((variable) => variable.value),
      };
    }

    if (command.body === null || command.body === undefined || command.body.trim().length === 0) {
      throw invalidMessageInput('body', 'body is required when no templateId is supplied');
    }

    return {
      subject: command.subject ?? null,
      body: renderTemplate(command.body, values, 'body'),
      providerTemplateName: null,
      language: 'en',
      providerParameters: [],
    };
  }

  private resolveSchedule(command: TriggerFollowUpCommand, channel: Channel, now: Date): Date {
    if (command.scheduledFor !== null && command.scheduledFor !== undefined) {
      const parsed = new Date(command.scheduledFor);
      if (Number.isNaN(parsed.getTime())) {
        throw invalidMessageInput('scheduledFor', 'scheduledFor must be an ISO-8601 timestamp');
      }
      return parsed;
    }

    return nextAllowedDispatch(now, channel, this.dependencies.defaultSendingWindow);
  }

  private assertSameContent(existing: OutboundMessage, candidate: OutboundMessage): void {
    if (
      existing.leadId !== candidate.leadId ||
      existing.channel !== candidate.channel ||
      existing.recipient !== candidate.recipient ||
      existing.subject !== candidate.subject ||
      existing.body !== candidate.body ||
      existing.templateId !== candidate.templateId
    ) {
      throw idempotencyKeyReused();
    }
  }
}
