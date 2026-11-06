import { createPublicKey, verify as verifySignature } from 'node:crypto';
import type { Channel } from '../domain/channel.js';
import type {
  DispatchAcceptance,
  DispatchRequest,
  VerifiedWebhook,
  WebhookVerificationInput,
} from '../application/ports/messaging-gateway.js';
import { ProviderDispatchError } from '../application/ports/messaging-gateway.js';
import type { SuppressionNotice } from '../application/ports/messaging-gateway.js';
import type { DeliveryReceipt } from '../domain/outbound-message.js';
import {
  invalidWebhookPayload,
  invalidWebhookSignature,
  webhookNotConfigured,
} from '../domain/errors.js';
import { parseJsonValue, performHttpRequest, readString } from './http.js';
import type { ProviderAdapter } from './provider-adapter.js';
import { bodyFingerprint } from './webhook-signature.js';

export interface SendGridOptions {
  readonly apiKey?: string;
  readonly fromAddress?: string;
  readonly fromName: string;
  /**
   * Base64-encoded DER SubjectPublicKeyInfo for the SendGrid event-webhook
   * signing key. Without it the webhook fails closed with 503.
   */
  readonly webhookVerificationKey?: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

const PROVIDER = 'sendgrid';

interface ParsedEvent {
  readonly event: string;
  readonly providerMessageId: string | null;
  readonly email: string | null;
  readonly occurredAt: Date;
  readonly reason: string | null;
}

function toDate(value: unknown, fallback: Date): Date {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // SendGrid timestamps are Unix seconds.
    const millis = value > 1_000_000_000_000 ? value : value * 1_000;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? fallback : date;
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? fallback : date;
  }
  return fallback;
}

function normalizeMessageId(value: string): string {
  // SendGrid appends a receiving-filter suffix after the first dot; the prefix
  // is the `X-Message-Id` returned when the message was accepted.
  const base = value.split('.')[0];
  return base === undefined || base.length === 0 ? value : base;
}

function parseEvents(rawBody: Buffer, now: Date): readonly ParsedEvent[] {
  const parsed = parseJsonValue(rawBody.toString('utf8'));
  if (!Array.isArray(parsed)) {
    throw invalidWebhookPayload(PROVIDER, 'body');
  }

  const events: ParsedEvent[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const event = readString(record, 'event');
    if (event === undefined) {
      continue;
    }
    const sgMessageId = readString(record, 'sg_message_id');
    events.push({
      event,
      providerMessageId: sgMessageId === undefined ? null : normalizeMessageId(sgMessageId),
      email: readString(record, 'email') ?? null,
      occurredAt: toDate(record.timestamp, now),
      reason: readString(record, 'reason') ?? null,
    });
  }

  return events;
}

/**
 * SendGrid v3 Mail Send adapter.
 *
 * The internal message id is reused as the provider idempotency key, which is
 * safe for retries of the *same* message and distinct across messages. Open and
 * click tracking are disabled: a loft contractor needs delivery facts, not
 * surveillance of a homeowner's inbox.
 */
export class SendGridEmailGateway implements ProviderAdapter {
  readonly provider = PROVIDER;
  readonly channel: Channel = 'email';

  constructor(private readonly options: SendGridOptions) {}

  configured(): boolean {
    return this.options.apiKey !== undefined && this.options.fromAddress !== undefined;
  }

  async send(request: DispatchRequest): Promise<DispatchAcceptance> {
    const { apiKey, fromAddress, fromName, baseUrl, timeoutMs } = this.options;
    if (apiKey === undefined || fromAddress === undefined) {
      throw new ProviderDispatchError('SendGrid is not configured', {
        retryable: true,
        code: 'PROVIDER_NOT_CONFIGURED',
      });
    }
    if (request.subject === null) {
      throw new ProviderDispatchError('SendGrid requires a subject', {
        retryable: false,
        code: 'SENDGRID_SUBJECT_REQUIRED',
      });
    }

    const payload = {
      personalizations: [
        {
          to: [{ email: request.recipient }],
          custom_args: { outreach_message_id: request.messageId },
        },
      ],
      from: { email: fromAddress, name: fromName },
      subject: request.subject,
      content: [{ type: 'text/plain', value: request.body }],
      custom_args: { outreach_message_id: request.messageId },
      headers: { 'Idempotency-Key': request.messageId },
      tracking_settings: {
        click_tracking: { enable: false, enable_text: false },
        open_tracking: { enable: false },
      },
    };

    const response = await performHttpRequest({
      url: `${baseUrl}/v3/mail/send`,
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      timeoutMs,
    });

    if (response.status >= 200 && response.status < 300) {
      const providerMessageId = response.header('x-message-id') ?? request.messageId;
      return { provider: PROVIDER, providerMessageId, acceptedAt: new Date() };
    }

    throw new ProviderDispatchError(`SendGrid rejected the message with HTTP ${response.status}`, {
      retryable: response.status === 429 || response.status >= 500,
      code: `SENDGRID_HTTP_${response.status}`,
      statusCode: response.status,
    });
  }

  verifyWebhook(input: WebhookVerificationInput): VerifiedWebhook {
    const { webhookVerificationKey } = this.options;
    if (webhookVerificationKey === undefined) {
      throw webhookNotConfigured(PROVIDER);
    }

    const rawBody = input.rawBody;
    const signature = input.headers['x-twilio-email-event-webhook-signature'];
    const timestamp = input.headers['x-twilio-email-event-webhook-timestamp'];
    if (rawBody === undefined || signature === undefined || timestamp === undefined) {
      throw invalidWebhookSignature(PROVIDER, 'missing signature headers or body');
    }

    let publicKey;
    try {
      publicKey = createPublicKey({
        key: Buffer.from(webhookVerificationKey, 'base64'),
        format: 'der',
        type: 'spki',
      });
    } catch {
      throw webhookNotConfigured(PROVIDER);
    }

    const signedPayload = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]);
    const valid = verifySignature(
      'sha256',
      signedPayload,
      publicKey,
      Buffer.from(signature, 'base64'),
    );
    if (!valid) {
      throw invalidWebhookSignature(PROVIDER, 'signature mismatch');
    }

    const now = new Date();
    const events = parseEvents(rawBody, now);
    const deliveries: DeliveryReceipt[] = [];
    const suppressions: SuppressionNotice[] = [];

    for (const event of events) {
      if (event.providerMessageId === null) {
        continue;
      }

      switch (event.event) {
        case 'delivered':
          deliveries.push({
            provider: PROVIDER,
            providerMessageId: event.providerMessageId,
            state: 'delivered',
            occurredAt: event.occurredAt,
            failureCode: null,
            failureReason: null,
          });
          break;
        case 'bounce':
        case 'dropped':
          deliveries.push({
            provider: PROVIDER,
            providerMessageId: event.providerMessageId,
            state: 'failed',
            occurredAt: event.occurredAt,
            failureCode: `SENDGRID_${event.event.toUpperCase()}`,
            failureReason: event.reason ?? `SendGrid reported a ${event.event}`,
          });
          if (event.email !== null) {
            suppressions.push({
              channel: 'email',
              recipient: event.email,
              reason: 'hard_bounce',
              occurredAt: event.occurredAt,
              providerMessageId: event.providerMessageId,
            });
          }
          break;
        case 'spamreport':
          deliveries.push({
            provider: PROVIDER,
            providerMessageId: event.providerMessageId,
            state: 'failed',
            occurredAt: event.occurredAt,
            failureCode: 'SENDGRID_SPAMREPORT',
            failureReason: 'Recipient marked the message as spam',
          });
          if (event.email !== null) {
            suppressions.push({
              channel: 'email',
              recipient: event.email,
              reason: 'complaint',
              occurredAt: event.occurredAt,
              providerMessageId: event.providerMessageId,
            });
          }
          break;
        case 'unsubscribe':
        case 'group_unsubscribe':
          if (event.email !== null) {
            suppressions.push({
              channel: 'email',
              recipient: event.email,
              reason: 'stop_keyword',
              occurredAt: event.occurredAt,
              providerMessageId: event.providerMessageId,
            });
          }
          break;
        default:
          // open/click/processed carry no delivery fact worth persisting.
          break;
      }
    }

    return {
      provider: PROVIDER,
      eventId: `${PROVIDER}:${bodyFingerprint(rawBody)}`,
      deliveries,
      suppressions,
    };
  }
}
