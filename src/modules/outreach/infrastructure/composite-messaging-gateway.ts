import type { Channel } from '../domain/channel.js';
import { channelDisabled, webhookProviderUnsupported } from '../domain/errors.js';
import type {
  DispatchAcceptance,
  DispatchRequest,
  MessagingGateway,
  SubscriptionChallengeInput,
  VerifiedWebhook,
  WebhookVerificationInput,
} from '../application/ports/messaging-gateway.js';
import type { ProviderAdapter } from './provider-adapter.js';

export interface CompositeMessagingGatewayOptions {
  /** Channels the deployment has enabled; a disabled channel fails closed. */
  readonly enabledChannels: readonly Channel[];
  readonly providers: readonly ProviderAdapter[];
}

/**
 * Routes a dispatch or webhook to the provider that owns the channel.
 *
 * Disabled channels are a permanent configuration error (retrying cannot help);
 * enabled-but-unconfigured channels surface as provider errors so a missing
 * credential is visible in health details instead of silently dropping messages.
 */
export class CompositeMessagingGateway implements MessagingGateway {
  private readonly senders = new Map<Channel, ProviderAdapter>();
  private readonly webhooks = new Map<string, ProviderAdapter>();
  readonly configuredChannels: readonly Channel[];

  constructor(options: CompositeMessagingGatewayOptions) {
    const enabled = new Set(options.enabledChannels);

    for (const provider of options.providers) {
      this.webhooks.set(provider.provider, provider);
      if (enabled.has(provider.channel)) {
        this.senders.set(provider.channel, provider);
      }
    }

    this.configuredChannels = options.providers
      .filter((provider) => enabled.has(provider.channel) && provider.configured())
      .map((provider) => provider.channel);
  }

  send(request: DispatchRequest): Promise<DispatchAcceptance> {
    const provider = this.senders.get(request.channel);
    if (provider === undefined) {
      throw channelDisabled(request.channel);
    }
    return provider.send(request);
  }

  verifyWebhook(input: WebhookVerificationInput): Promise<VerifiedWebhook> | VerifiedWebhook {
    const provider = this.webhooks.get(input.provider);
    if (provider === undefined) {
      throw webhookProviderUnsupported(input.provider);
    }
    return provider.verifyWebhook(input);
  }

  verifySubscriptionChallenge(input: SubscriptionChallengeInput): string | undefined {
    const provider = this.webhooks.get(input.provider);
    return provider?.verifySubscriptionChallenge?.(input.query);
  }
}
