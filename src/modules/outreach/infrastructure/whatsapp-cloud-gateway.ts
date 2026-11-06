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
import { invalidWebhookSignature, webhookNotConfigured } from '../domain/errors.js';
import { parseJsonObject, performHttpRequest, readArray, readRecord, readString } from './http.js';
import type { ProviderAdapter } from './provider-adapter.js';
import { bodyFingerprint, hmacDigest, isOptOutKeyword, secureEquals } from './webhook-signature.js';

export interface WhatsAppOptions {
  readonly phoneNumberId?: string;
  readonly accessToken?: string;
  readonly appSecret?: string;
  readonly verifyToken?: string;
  readonly baseUrl: string;
  readonly apiVersion: string;
  readonly timeoutMs: number;
}

const PROVIDER = 'whatsapp';

function toDate(value: string | undefined): Date {
  if (value === undefined) {
    return new Date();
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) {
    return new Date();
  }
  return new Date(seconds * 1_000);
}

function failureReason(errors: readonly unknown[]): {
  readonly code: string;
  readonly reason: string;
} {
  const first = errors[0];
  if (typeof first !== 'object' || first === null || Array.isArray(first)) {
    return { code: 'WHATSAPP_UNDELIVERED', reason: 'WhatsApp reported a delivery failure' };
  }
  const record = first as Record<string, unknown>;
  const code = readString(record, 'code') ?? 'WHATSAPP_UNDELIVERED';
  const title = readString(record, 'title') ?? 'WhatsApp reported a delivery failure';
  return { code: `WHATSAPP_${code}`, reason: title };
}

/**
 * WhatsApp Cloud API adapter.
 *
 * Business-initiated messages must use a pre-approved template, so the adapter
 * refuses a free-form body: sending one would be rejected by Meta and could put
 * the number's quality rating at risk. The template's positional parameters are
 * rendered by the domain and forwarded in declared order.
 */
export class WhatsAppCloudGateway implements ProviderAdapter {
  readonly provider = PROVIDER;
  readonly channel: Channel = 'whatsapp';

  constructor(private readonly options: WhatsAppOptions) {}

  configured(): boolean {
    return this.options.phoneNumberId !== undefined && this.options.accessToken !== undefined;
  }

  async send(request: DispatchRequest): Promise<DispatchAcceptance> {
    const { phoneNumberId, accessToken, baseUrl, apiVersion, timeoutMs } = this.options;
    if (phoneNumberId === undefined || accessToken === undefined) {
      throw new ProviderDispatchError('WhatsApp is not configured', {
        retryable: true,
        code: 'PROVIDER_NOT_CONFIGURED',
      });
    }
    if (request.providerTemplate === null) {
      throw new ProviderDispatchError(
        'WhatsApp requires an approved template for business-initiated messages',
        { retryable: false, code: 'WHATSAPP_TEMPLATE_REQUIRED' },
      );
    }

    const { name, language, parameters } = request.providerTemplate;
    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: request.recipient.replace(/^\+/, ''),
      type: 'template',
      template: {
        name,
        language: { code: language },
        ...(parameters.length === 0
          ? {}
          : {
              components: [
                {
                  type: 'body',
                  parameters: parameters.map((text) => ({ type: 'text', text })),
                },
              ],
            }),
      },
    };

    const response = await performHttpRequest({
      url: `${baseUrl}/${apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`,
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      timeoutMs,
    });

    const body = parseJsonObject(response.body);

    if (response.status >= 200 && response.status < 300) {
      const messages = body === undefined ? [] : readArray(body, 'messages');
      const first = messages[0];
      const id =
        typeof first === 'object' && first !== null && !Array.isArray(first)
          ? readString(first as Record<string, unknown>, 'id')
          : undefined;
      if (id === undefined) {
        throw new ProviderDispatchError('WhatsApp accepted the request without a message id', {
          retryable: true,
          code: 'PROVIDER_BAD_RESPONSE',
          statusCode: response.status,
        });
      }
      return { provider: PROVIDER, providerMessageId: id, acceptedAt: new Date() };
    }

    const error = body === undefined ? undefined : readRecord(body, 'error');
    const reason =
      error === undefined
        ? `WhatsApp rejected the message with HTTP ${response.status}`
        : (readString(error, 'message') ?? 'WhatsApp rejected the message');

    throw new ProviderDispatchError(reason, {
      retryable: response.status === 429 || response.status >= 500,
      code: `WHATSAPP_HTTP_${response.status}`,
      statusCode: response.status,
    });
  }

  verifyWebhook(input: WebhookVerificationInput): VerifiedWebhook {
    const { appSecret } = this.options;
    if (appSecret === undefined) {
      throw webhookNotConfigured(PROVIDER);
    }

    const rawBody = input.rawBody;
    const signature = input.headers['x-hub-signature-256'];
    if (rawBody === undefined || signature === undefined) {
      throw invalidWebhookSignature(PROVIDER, 'missing signature or body');
    }

    const expected = `sha256=${hmacDigest('sha256', appSecret, rawBody, 'hex')}`;
    if (!secureEquals(signature, expected)) {
      throw invalidWebhookSignature(PROVIDER, 'signature mismatch');
    }

    const now = new Date();
    const deliveries: DeliveryReceipt[] = [];
    const suppressions: SuppressionNotice[] = [];
    const payload = parseJsonObject(rawBody.toString('utf8'));

    if (payload !== undefined) {
      for (const entry of readArray(payload, 'entry')) {
        const entryRecord = readRecordObject(entry);
        if (entryRecord === undefined) {
          continue;
        }
        for (const change of readArray(entryRecord, 'changes')) {
          const changeRecord = readRecordObject(change);
          if (changeRecord === undefined) {
            continue;
          }
          const value = readRecord(changeRecord, 'value');
          if (value === undefined) {
            continue;
          }

          for (const status of readArray(value, 'statuses')) {
            const statusRecord = readRecordObject(status);
            if (statusRecord === undefined) {
              continue;
            }
            const messageId = readString(statusRecord, 'id');
            const statusValue = readString(statusRecord, 'status');
            if (messageId === undefined || statusValue === undefined) {
              continue;
            }
            const occurredAt = toDate(readString(statusRecord, 'timestamp'));

            if (statusValue === 'delivered' || statusValue === 'read') {
              deliveries.push({
                provider: PROVIDER,
                providerMessageId: messageId,
                state: 'delivered',
                occurredAt,
                failureCode: null,
                failureReason: null,
              });
            } else if (statusValue === 'failed') {
              const failure = failureReason(readArray(statusRecord, 'errors'));
              deliveries.push({
                provider: PROVIDER,
                providerMessageId: messageId,
                state: 'failed',
                occurredAt,
                failureCode: failure.code,
                failureReason: failure.reason,
              });
            }
          }

          for (const message of readArray(value, 'messages')) {
            const messageRecord = readRecordObject(message);
            if (messageRecord === undefined) {
              continue;
            }
            const from = readString(messageRecord, 'from');
            const text = readRecord(messageRecord, 'text');
            const body = text === undefined ? undefined : readString(text, 'body');
            if (from !== undefined && body !== undefined && isOptOutKeyword(body)) {
              suppressions.push({
                channel: 'whatsapp',
                recipient: from.startsWith('+') ? from : `+${from}`,
                reason: 'stop_keyword',
                occurredAt: now,
                providerMessageId: readString(messageRecord, 'id') ?? null,
              });
            }
          }
        }
      }
    }

    return {
      provider: PROVIDER,
      eventId: `${PROVIDER}:${bodyFingerprint(rawBody)}`,
      deliveries,
      suppressions,
    };
  }

  verifySubscriptionChallenge(
    query: Readonly<Record<string, string | undefined>>,
  ): string | undefined {
    if (query['hub.mode'] !== 'subscribe') {
      return undefined;
    }
    if (this.options.verifyToken === undefined) {
      throw webhookNotConfigured(PROVIDER);
    }
    if (query['hub.verify_token'] !== this.options.verifyToken) {
      return undefined;
    }
    return query['hub.challenge'];
  }
}

function readRecordObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}
