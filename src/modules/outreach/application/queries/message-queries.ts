import type { DeliveryState } from '../../domain/outbound-message.js';
import { messageNotFound } from '../../domain/errors.js';
import type { OutboundMessageRepository } from '../ports/outbound-message-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toOutboundMessageView, type OutboundMessageView } from '../views.js';

export interface ListMessagesQuery {
  readonly status?: DeliveryState;
  readonly leadId?: string;
  readonly sequenceId?: string;
  readonly limit?: number;
}

const DEFAULT_LIMIT = 25;

/** Reads one tenant's outreach history. Never exposes another tenant's rows. */
export class GetMessageHandler {
  constructor(
    private readonly repository: OutboundMessageRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(tenantId: string, messageId: string): Promise<OutboundMessageView> {
    await this.tenantGuard.requireTenant(tenantId);

    const message = await this.repository.findById(tenantId, messageId);
    if (message === undefined) {
      throw messageNotFound();
    }
    return toOutboundMessageView(message);
  }
}

export class ListMessagesHandler {
  constructor(
    private readonly repository: OutboundMessageRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(
    tenantId: string,
    query: ListMessagesQuery = {},
  ): Promise<readonly OutboundMessageView[]> {
    await this.tenantGuard.requireTenant(tenantId);

    const messages = await this.repository.list(tenantId, {
      limit: query.limit ?? DEFAULT_LIMIT,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.leadId === undefined ? {} : { leadId: query.leadId }),
      ...(query.sequenceId === undefined ? {} : { sequenceId: query.sequenceId }),
    });

    return messages.map(toOutboundMessageView);
  }
}
