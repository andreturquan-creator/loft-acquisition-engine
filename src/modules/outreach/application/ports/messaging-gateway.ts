import type { Channel } from '../../domain/channel.js';
import type { DeliveryReceipt } from '../../domain/outbound-message.js';
import type { SuppressionReason } from '../../domain/suppression.js';

/** Reference to an approved provider-side template (WhatsApp). */
export interface ProviderTemplateReference {
  readonly name: string;
  readonly language: string;
  /** Positional body parameters, in the order the approved template declares. */
  readonly parameters: readonly string[];
}

export interface DispatchRequest {
  readonly tenantId: string;
  readonly messageId: string;
  /** Stable provider idempotency key; the same value is reused on retries. */
  readonly idempotencyKey: string;
  readonly channel: Channel;
  readonly recipient: string;
  readonly subject: string | null;
  readonly body: string;
  readonly providerTemplate: ProviderTemplateReference | null;
  readonly requestedAt: Date;
}

export interface DispatchAcceptance {
  readonly provider: string;
  readonly providerMessageId: string;
  readonly acceptedAt: Date;
}

export interface ProviderDispatchErrorOptions {
  readonly retryable: boolean;
  readonly code: string;
  readonly statusCode?: number | null;
  readonly cause?: unknown;
}

/**
 * Classified provider failure.
 *
 * Retryable failures (timeout, 429, 5xx) return the message to the queue;
 * permanent failures (invalid recipient, rejected content) fail it immediately
 * so a bad address never burns the whole retry budget.
 */
export class ProviderDispatchError extends Error {
  readonly retryable: boolean;
  readonly code: string;
  readonly statusCode: number | null;

  constructor(message: string, options: ProviderDispatchErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderDispatchError';
    this.retryable = options.retryable;
    this.code = options.code;
    this.statusCode = options.statusCode ?? null;
  }
}

export function isProviderDispatchError(error: unknown): error is ProviderDispatchError {
  return error instanceof ProviderDispatchError;
}

export interface SuppressionNotice {
  readonly channel: Channel;
  readonly recipient: string;
  readonly reason: SuppressionReason;
  readonly occurredAt: Date;
  /** When the provider identifies the message, the tenant is resolved directly. */
  readonly providerMessageId: string | null;
}

export interface VerifiedWebhook {
  readonly provider: string;
  /** Provider-side event id, used to make webhook handling idempotent. */
  readonly eventId: string;
  readonly deliveries: readonly DeliveryReceipt[];
  readonly suppressions: readonly SuppressionNotice[];
}

export interface WebhookVerificationInput {
  readonly provider: string;
  /**
   * Exact received bytes. Required for HMAC/ECDSA providers; `undefined` means
   * the body was already consumed by a different parser.
   */
  readonly rawBody: Buffer | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** Absolute URL the provider signed, reconstructed from the request. */
  readonly url: string;
}

export interface SubscriptionChallengeInput {
  readonly provider: string;
  readonly query: Readonly<Record<string, string | undefined>>;
}

export interface MessagingGateway {
  /** Channels with usable credentials; a disabled channel fails closed. */
  readonly configuredChannels: readonly Channel[];

  send(request: DispatchRequest): Promise<DispatchAcceptance>;

  /** Throws `AppError` (400/503) when the payload or signature is invalid. */
  verifyWebhook(input: WebhookVerificationInput): Promise<VerifiedWebhook> | VerifiedWebhook;

  /** Meta-style GET challenge; `undefined` when the provider does not use one. */
  verifySubscriptionChallenge(input: SubscriptionChallengeInput): string | undefined;
}
