import { randomUUID } from 'node:crypto';
import type { Logger } from '../../../../shared/index.js';
import type { Channel } from '../../domain/channel.js';
import {
  MessageTemplate,
  type CreateTemplateInput,
  type ReviseTemplateInput,
} from '../../domain/message-template.js';
import { templateNotFound, templateVersionConflict } from '../../domain/errors.js';
import type { MessageTemplateRepository } from '../ports/message-template-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toMessageTemplateView, type MessageTemplateView } from '../views.js';

export interface CreateTemplateCommand {
  readonly code: string;
  readonly name: string;
  readonly channel: Channel;
  readonly subject?: string | null;
  readonly body: string;
  readonly providerTemplateName?: string | null;
  readonly language?: string;
  readonly status?: 'draft' | 'active';
}

export interface UpdateTemplateCommand {
  readonly expectedVersion: number;
  readonly name: string;
  readonly subject?: string | null;
  readonly body: string;
  readonly providerTemplateName?: string | null;
  readonly language?: string;
  readonly status?: 'draft' | 'active';
}

/**
 * Creates a template.
 *
 * The aggregate owns channel formatting, variable extraction and the opt-out
 * requirement; the handler only generates identity, checks the tenant and
 * persists. A duplicate code is surfaced by the repository as 409.
 */
export class CreateTemplateHandler {
  constructor(
    private readonly repository: MessageTemplateRepository,
    private readonly tenantGuard: TenantGuard,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(tenantId: string, command: CreateTemplateCommand): Promise<MessageTemplateView> {
    await this.tenantGuard.requireActiveTenant(tenantId);

    const input: CreateTemplateInput = {
      id: randomUUID(),
      tenantId,
      code: command.code,
      name: command.name,
      channel: command.channel,
      body: command.body,
      ...(command.subject === undefined ? {} : { subject: command.subject }),
      ...(command.providerTemplateName === undefined
        ? {}
        : { providerTemplateName: command.providerTemplateName }),
      ...(command.language === undefined ? {} : { language: command.language }),
      ...(command.status === undefined ? {} : { status: command.status }),
      now: this.now(),
    };

    const saved = await this.repository.insert(MessageTemplate.create(input));
    this.logger.info(
      {
        tenantId,
        templateId: saved.id,
        channel: saved.channel,
        version: saved.version,
        variables: saved.variables.length,
      },
      'outreach template created',
    );

    return toMessageTemplateView(saved);
  }
}

/**
 * Replaces a template's content as a new version.
 *
 * `expectedVersion` makes two administrators editing the same wording a
 * detectable conflict instead of a silent overwrite that would change what the
 * next homeowner receives.
 */
export class UpdateTemplateHandler {
  constructor(
    private readonly repository: MessageTemplateRepository,
    private readonly tenantGuard: TenantGuard,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(
    tenantId: string,
    templateId: string,
    command: UpdateTemplateCommand,
  ): Promise<MessageTemplateView> {
    await this.tenantGuard.requireActiveTenant(tenantId);

    const template = await this.repository.findById(tenantId, templateId);
    if (template === undefined) {
      throw templateNotFound();
    }

    const revision: ReviseTemplateInput = {
      name: command.name,
      body: command.body,
      ...(command.subject === undefined ? {} : { subject: command.subject }),
      ...(command.providerTemplateName === undefined
        ? {}
        : { providerTemplateName: command.providerTemplateName }),
      ...(command.language === undefined ? {} : { language: command.language }),
      ...(command.status === undefined ? {} : { status: command.status }),
      now: this.now(),
    };

    const revised = template.revise(revision);
    const saved = await this.repository.update(revised, command.expectedVersion);
    if (saved === undefined) {
      throw templateVersionConflict(command.expectedVersion);
    }

    this.logger.info(
      { tenantId, templateId: saved.id, version: saved.version, status: saved.status },
      'outreach template revised',
    );

    return toMessageTemplateView(saved);
  }
}

export class ArchiveTemplateHandler {
  constructor(
    private readonly repository: MessageTemplateRepository,
    private readonly tenantGuard: TenantGuard,
    private readonly logger: Logger,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(tenantId: string, templateId: string): Promise<MessageTemplateView> {
    await this.tenantGuard.requireActiveTenant(tenantId);

    const template = await this.repository.findById(tenantId, templateId);
    if (template === undefined) {
      throw templateNotFound();
    }

    const archived = template.archive(this.now());
    const saved =
      archived === template ? template : await this.repository.update(archived, template.version);
    if (saved === undefined) {
      throw templateVersionConflict(template.version);
    }

    this.logger.info({ tenantId, templateId: saved.id }, 'outreach template archived');
    return toMessageTemplateView(saved);
  }
}
