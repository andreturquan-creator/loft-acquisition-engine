import type { Channel } from '../domain/channel.js';
import type {
  DispatchAcceptance,
  DispatchRequest,
  VerifiedWebhook,
  WebhookVerificationInput,
} from '../application/ports/messaging-gateway.js';

/**
 * Contract implemented by every provider adapter.
 *
 * The composite gateway only depends on this interface, so adding a provider is
 * a new file plus one constructor argument; no application code changes.
 */
export interface ProviderAdapter {
  readonly provider: string;
  readonly channel: Channel;
  configured(): boolean;
  send(request: DispatchRequest): Promise<DispatchAcceptance>;
  verifyWebhook(input: WebhookVerificationInput): Promise<VerifiedWebhook> | VerifiedWebhook;
  verifySubscriptionChallenge?(
    query: Readonly<Record<string, string | undefined>>,
  ): string | undefined;
}
