import type { Logger } from '../../../../shared/index.js';
import { messageDataCorrupt } from '../../domain/errors.js';
import type { OutboundMessage } from '../../domain/outbound-message.js';
import { Suppression } from '../../domain/suppression.js';
import {
  messageDeliveredOutbox,
  messageFailedOutbox,
  messageRepliedOutbox,
  recipientSuppressedOutbox,
} from '../outbox-factory.js';
import type { DeliveryRepository } from '../ports/delivery-repository.js';
import type { MessagingGateway, WebhookVerificationInput } from '../ports/messaging-gateway.js';
import type { OutboundMessageRepository } from '../ports/outbound-message-repository.js';
import type { SequenceRepository } from '../ports/sequence-repository.js';
import { stopCadenceForLead } from '../stop-cadence.js';
import type { DeliveryWebhookView } from '../views.js';

export interface ProcessDeliveryWebhookDependencies {
  readonly gateway: MessagingGateway;
  readonly deliveries: DeliveryRepository;
  readonly messages: OutboundMessageRepository;
  readonly sequences: SequenceRepository;
  readonly logger: Logger;
  readonly now?: () => Date;
}

/**
 * Handles provider delivery receipts and inbound opt-outs.
 *
 * Webhooks are acknowledged with 2xx whenever the signature is valid, even if a
 * receipt is stale or unknown: a non-2xx makes the provider retry, and a retry
 * can never fix an event we deliberately ignore. Signature failures, by
 * contrast, are rejected before any state is touched.
 */
export class ProcessDeliveryWebhookHandler {
  private readonly dependencies: ProcessDeliveryWebhookDependencies;
  private readonly now: () => Date;

  constructor(dependencies: ProcessDeliveryWebhookDependencies) {
    this.dependencies = dependencies;
    this.now = dependencies.now ?? (() => new Date());
  }

  async handle(input: WebhookVerificationInput): Promise<DeliveryWebhookView> {
    const webhook = await this.dependencies.gateway.verifyWebhook(input);
    const now = this.now();

    const isNew = await this.dependencies.deliveries.claimProviderEvent({
      provider: webhook.provider,
      eventId: webhook.eventId,
      occurredAt: now,
      payload: {
        deliveries: webhook.deliveries.length,
        suppressions: webhook.suppressions.length,
      },
    });

    if (!isNew) {
      this.dependencies.logger.info(
        { provider: webhook.provider, eventId: webhook.eventId },
        'outreach webhook replayed; already processed',
      );
      return {
        provider: webhook.provider,
        duplicated: true,
        processed: 0,
        ignored: webhook.deliveries.length + webhook.suppressions.length,
        suppressed: 0,
      };
    }

    let processed = 0;
    let ignored = 0;
    let suppressed = 0;

    for (const receipt of webhook.deliveries) {
      const message = await this.dependencies.deliveries.findByProviderMessageId(
        receipt.provider,
        receipt.providerMessageId,
      );
      if (message === undefined) {
        ignored += 1;
        continue;
      }

      const next = message.applyReceipt(receipt, now);
      if (next === undefined) {
        ignored += 1;
        continue;
      }

      const saved = await this.dependencies.messages.save({
        previous: message,
        next,
        outbox: this.outboxFor(next, now),
      });
      if (saved === undefined) {
        ignored += 1;
        continue;
      }

      processed += 1;
      if (next.status === 'replied') {
        const cancelled = await this.dependencies.messages.cancelQueuedForLead({
          tenantId: next.tenantId,
          leadId: next.leadId,
          reasonCode: 'CANCELLED_BY_REPLY',
          now,
        });
        if (cancelled > 0) {
          this.dependencies.logger.info(
            { tenantId: next.tenantId, leadId: next.leadId, cancelled },
            'outreach cancelled queued messages after a reply',
          );
        }
        await stopCadenceForLead({
          sequences: this.dependencies.sequences,
          tenantId: next.tenantId,
          leadId: next.leadId,
          reason: 'reply-received',
          now,
          logger: this.dependencies.logger,
        });
      }
    }

    for (const notice of webhook.suppressions) {
      const message = await this.resolveSuppressedMessage(webhook.provider, notice);
      if (message === undefined) {
        ignored += 1;
        continue;
      }

      let suppression;
      try {
        suppression = Suppression.create({
          tenantId: message.tenantId,
          channel: notice.channel,
          recipient: notice.recipient,
          reason: notice.reason,
          now,
        });
      } catch (error) {
        this.dependencies.logger.warn(
          { err: error, provider: webhook.provider },
          'outreach opt-out could not be attributed to a tenant',
        );
        ignored += 1;
        continue;
      }

      const added = await this.dependencies.deliveries.addSuppression(
        suppression,
        recipientSuppressedOutbox(message.tenantId, suppression, now),
      );
      if (!added) {
        ignored += 1;
        continue;
      }

      suppressed += 1;
      await stopCadenceForLead({
        sequences: this.dependencies.sequences,
        tenantId: message.tenantId,
        leadId: message.leadId,
        reason: `suppressed:${suppression.reason}`,
        now,
        logger: this.dependencies.logger,
      });
    }

    this.dependencies.logger.info(
      { provider: webhook.provider, eventId: webhook.eventId, processed, ignored, suppressed },
      'outreach webhook processed',
    );

    return { provider: webhook.provider, duplicated: false, processed, ignored, suppressed };
  }

  private async resolveSuppressedMessage(
    provider: string,
    notice: {
      readonly channel: string;
      readonly recipient: string;
      readonly providerMessageId: string | null;
    },
  ): Promise<OutboundMessage | undefined> {
    if (notice.providerMessageId !== null) {
      const message = await this.dependencies.deliveries.findByProviderMessageId(
        provider,
        notice.providerMessageId,
      );
      if (message !== undefined) {
        return message;
      }
    }
    return this.dependencies.deliveries.findLatestByRecipient(notice.channel, notice.recipient);
  }

  private outboxFor(message: OutboundMessage, now: Date) {
    switch (message.status) {
      case 'delivered':
        return messageDeliveredOutbox(message, now);
      case 'replied':
        return messageRepliedOutbox(message, now);
      case 'failed':
        return messageFailedOutbox(message, now);
      default:
        throw messageDataCorrupt('status');
    }
  }
}
