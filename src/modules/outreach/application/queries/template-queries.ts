import type { Channel } from '../../domain/channel.js';
import type { TemplateStatus } from '../../domain/message-template.js';
import { templateNotFound } from '../../domain/errors.js';
import type { MessageTemplateRepository } from '../ports/message-template-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toMessageTemplateView, type MessageTemplateView } from '../views.js';

export interface ListTemplatesQuery {
  readonly channel?: Channel;
  readonly status?: TemplateStatus;
  readonly limit?: number;
}

const DEFAULT_LIMIT = 25;

export class GetTemplateHandler {
  constructor(
    private readonly repository: MessageTemplateRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(tenantId: string, templateId: string): Promise<MessageTemplateView> {
    await this.tenantGuard.requireTenant(tenantId);

    const template = await this.repository.findById(tenantId, templateId);
    if (template === undefined) {
      throw templateNotFound();
    }
    return toMessageTemplateView(template);
  }
}

export class ListTemplatesHandler {
  constructor(
    private readonly repository: MessageTemplateRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(
    tenantId: string,
    query: ListTemplatesQuery = {},
  ): Promise<readonly MessageTemplateView[]> {
    await this.tenantGuard.requireTenant(tenantId);

    const templates = await this.repository.list(tenantId, {
      limit: query.limit ?? DEFAULT_LIMIT,
      ...(query.channel === undefined ? {} : { channel: query.channel }),
      ...(query.status === undefined ? {} : { status: query.status }),
    });

    return templates.map(toMessageTemplateView);
  }
}
