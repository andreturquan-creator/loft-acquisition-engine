import type { Channel } from '../../domain/channel.js';
import type { MessageTemplate, TemplateStatus } from '../../domain/message-template.js';

export interface TemplateListOptions {
  readonly channel?: Channel;
  readonly status?: TemplateStatus;
  readonly limit: number;
}

/**
 * Persistence port for templates.
 *
 * `insert` must surface a unique `(tenant_id, code)` violation as
 * `TEMPLATE_CODE_TAKEN` (409). `update` is an optimistic-concurrency write:
 * returning `undefined` means the stored version is no longer `expectedVersion`.
 */
export interface MessageTemplateRepository {
  findById(tenantId: string, templateId: string): Promise<MessageTemplate | undefined>;
  findByCode(tenantId: string, code: string): Promise<MessageTemplate | undefined>;
  list(tenantId: string, options: TemplateListOptions): Promise<readonly MessageTemplate[]>;
  insert(template: MessageTemplate): Promise<MessageTemplate>;
  update(template: MessageTemplate, expectedVersion: number): Promise<MessageTemplate | undefined>;
}
