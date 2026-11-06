import type { Channel } from '../domain/channel.js';
import type {
  DispatchAcceptance,
  DispatchRequest,
  VerifiedWebhook,
  WebhookVerificationInput,
} from '../application/ports/messaging-gateway.js';
import type { DeliveryReceipt } from '../domain/outbound-message.js';
import type { SuppressionNotice } from '../application/ports/messaging-gateway.js';
import {
  invalidWebhookPayload,
  invalidWebhookSignature,
  webhookNotConfigured,
} from '../domain/errors.js';
import type { ProviderAdapter } from './provider-adapter.js';
import { ProviderDispatchError } from '../application/ports/messaging-gateway.js';
import { performHttpRequest, parseJsonObject, readString } from './http.js';
import { bodyFingerprint, hmacDigest, isOptOutKeyword, secureEquals } from './webhook-signature.js';

export interface TwilioSmsOptions {
  readonly accountSid?: string;
  readonly authToken?: string;
  readonly fromNumber?: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

const PROVIDER = 'twilio';

/**
 * Twilio Programmable SMS adapter.
 *
 * Twilio has no idempotency key, so a retry after an ambiguous timeout can
 * duplicate a message. That trade-off is explicit: the dispatcher bounds it with
 * a retry budget, and the provider message id stored on success lets webhooks
 * reconcile the delivery. The alternative — never retrying a timeout — loses
 * replies that a homeowner is waiting for.
 */
export class TwilioSmsGateway implements ProviderAdapter {
  readonly provider = PROVIDER;
  readonly channel: Channel = 'sms';

  constructor(private readonly options: TwilioSmsOptions) {}

  configured(): boolean {
    return (
      this.options.accountSid !== undefined &&
      this.options.authToken !== undefined &&
      this.options.fromNumber !== undefined
    );
  }

  async send(request: DispatchRequest): Promise<DispatchAcceptance> {
    const { accountSid, authToken, fromNumber, baseUrl, timeoutMs } = this.options;
    if (accountSid === undefined || authToken === undefined || fromNumber === undefined) {
      throw new ProviderDispatchError('Twilio credentials are not configured', {
        retryable: true,
        code: 'PROVIDER_NOT_CONFIGURED',
      });
    }

    const form = new URLSearchParams({
      To: request.recipient,
      From: fromNumber,
      Body: request.body,
    });

    const response = await performHttpRequest({
      url: `${baseUrl}/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      timeoutMs,
    });

    const payload = parseJsonObject(response.body);

    if (response.status >= 200 && response.status < 300) {
      const sid = payload === undefined ? undefined : readString(payload, 'sid');
      if (sid === undefined) {
        throw new ProviderDispatchError('Twilio accepted the request without a message sid', {
          retryable: true,
          code: 'PROVIDER_BAD_RESPONSE',
          statusCode: response.status,
        });
      }
      return { provider: PROVIDER, providerMessageId: sid, acceptedAt: new Date() };
    }

    const reason =
      (payload === undefined ? undefined : readString(payload, 'message')) ??
      `Twilio rejected the message with HTTP ${response.status}`;
    throw new ProviderDispatchError(reason, {
      retryable: response.status === 429 || response.status >= 500,
      code: `TWILIO_HTTP_${response.status}`,
      statusCode: response.status,
    });
  }

  verifyWebhook(input: WebhookVerificationInput): VerifiedWebhook {
    const { authToken } = this.options;
    if (authToken === undefined) {
      throw webhookNotConfigured(PROVIDER);
    }

    const rawBody = input.rawBody;
    const signature = input.headers['x-twilio-signature'];
    if (rawBody === undefined || signature === undefined) {
      throw invalidWebhookSignature(PROVIDER, 'missing signature or body');
    }

    const parameters = new URLSearchParams(rawBody.toString('utf8'));
    const signedPayload = [...parameters.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, value]) => `${name}${value}`)
      .join('');
    const expected = hmacDigest('sha1', authToken, `${input.url}${signedPayload}`, 'base64');

    if (!secureEquals(signature, expected)) {
      throw invalidWebhookSignature(PROVIDER, 'signature mismatch');
    }

    const now = new Date();
    const messageStatus = parameters.get('MessageStatus') ?? parameters.get('SmsStatus');
    const inboundBody = parameters.get('Body');
    const from = parameters.get('From');
    const deliveries: DeliveryReceipt[] = [];
    const suppressions: SuppressionNotice[] = [];
    let eventId = `${PROVIDER}:${bodyFingerprint(rawBody)}`;

    if (messageStatus !== null) {
      const messageSid = parameters.get('MessageSid') ?? parameters.get('SmsSid');
      if (messageSid === null) {
        throw invalidWebhookPayload(PROVIDER, 'MessageSid');
      }
      eventId = `${PROVIDER}:${messageSid}:${messageStatus}:${bodyFingerprint(rawBody)}`;
      const state =
        messageStatus === 'delivered'
          ? 'delivered'
          : messageStatus === 'failed' || messageStatus === 'undelivered'
            ? 'failed'
            : undefined;

      if (state !== undefined) {
        const errorCode = parameters.get('ErrorCode');
        deliveries.push({
          provider: PROVIDER,
          providerMessageId: messageSid,
          state,
          occurredAt: now,
          failureCode: state === 'failed' ? `TWILIO_${errorCode ?? 'UNDELIVERED'}` : null,
          failureReason:
            state === 'failed'
              ? (parameters.get('ErrorMessage') ?? `Twilio reported ${messageStatus}`)
              : null,
        });
      }
    } else if (inboundBody !== null) {
      if (from !== null && isOptOutKeyword(inboundBody)) {
        suppressions.push({
          channel: 'sms',
          recipient: from,
          reason: 'stop_keyword',
          occurredAt: now,
          providerMessageId: null,
        });
      }
    } else {
      throw invalidWebhookPayload(PROVIDER, 'MessageStatus');
    }

    return { provider: PROVIDER, eventId, deliveries, suppressions };
  }
}
