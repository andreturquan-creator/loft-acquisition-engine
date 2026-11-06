import type {
  ArchiveTemplateHandler,
  CreateTemplateCommand,
  CreateTemplateHandler,
  UpdateTemplateCommand,
  UpdateTemplateHandler,
} from './commands/template-commands.js';
import type {
  CreateSequenceCommand,
  CreateSequenceHandler,
  SequenceStatusAction,
  UpdateSequenceStatusHandler,
} from './commands/sequence-commands.js';
import type {
  TriggerFollowUpCommand,
  TriggerFollowUpHandler,
  TriggerFollowUpResult,
} from './commands/trigger-follow-up.handler.js';
import type { ProcessDeliveryWebhookHandler } from './commands/process-delivery-webhook.handler.js';
import type {
  DispatchDueMessagesHandler,
  DispatchDueOptions,
} from './commands/dispatch-messages.handler.js';
import type {
  ListMessagesHandler,
  ListMessagesQuery,
  GetMessageHandler,
} from './queries/message-queries.js';
import type {
  GetSequenceHandler,
  ListSequencesHandler,
  ListSequencesQuery,
} from './queries/sequence-queries.js';
import type {
  GetTemplateHandler,
  ListTemplatesHandler,
  ListTemplatesQuery,
} from './queries/template-queries.js';
import type { WebhookVerificationInput } from './ports/messaging-gateway.js';
import type {
  DeliveryWebhookView,
  DispatchSummaryView,
  MessageTemplateView,
  OutboundMessageView,
  SequenceView,
} from './views.js';

/**
 * Use-case surface consumed by the HTTP adapter.
 *
 * The router cannot reach a repository, an aggregate or a provider gateway:
 * every operation is a named use case with its own validation and audit trail.
 */
export interface OutreachService {
  createTemplate(tenantId: string, command: CreateTemplateCommand): Promise<MessageTemplateView>;
  updateTemplate(
    tenantId: string,
    templateId: string,
    command: UpdateTemplateCommand,
  ): Promise<MessageTemplateView>;
  archiveTemplate(tenantId: string, templateId: string): Promise<MessageTemplateView>;
  getTemplate(tenantId: string, templateId: string): Promise<MessageTemplateView>;
  listTemplates(
    tenantId: string,
    query?: ListTemplatesQuery,
  ): Promise<readonly MessageTemplateView[]>;

  createSequence(tenantId: string, command: CreateSequenceCommand): Promise<SequenceView>;
  updateSequenceStatus(
    tenantId: string,
    sequenceId: string,
    action: SequenceStatusAction,
  ): Promise<SequenceView>;
  getSequence(tenantId: string, sequenceId: string): Promise<SequenceView>;
  listSequences(tenantId: string, query?: ListSequencesQuery): Promise<readonly SequenceView[]>;

  triggerFollowUp(
    tenantId: string,
    command: TriggerFollowUpCommand,
  ): Promise<TriggerFollowUpResult>;
  listMessages(
    tenantId: string,
    query?: ListMessagesQuery,
  ): Promise<readonly OutboundMessageView[]>;
  getMessage(tenantId: string, messageId: string): Promise<OutboundMessageView>;

  dispatchDue(options?: DispatchDueOptions): Promise<DispatchSummaryView>;
  processDeliveryWebhook(input: WebhookVerificationInput): Promise<DeliveryWebhookView>;
}

export interface OutreachServiceHandlers {
  readonly createTemplate: CreateTemplateHandler;
  readonly updateTemplate: UpdateTemplateHandler;
  readonly archiveTemplate: ArchiveTemplateHandler;
  readonly getTemplate: GetTemplateHandler;
  readonly listTemplates: ListTemplatesHandler;
  readonly createSequence: CreateSequenceHandler;
  readonly updateSequenceStatus: UpdateSequenceStatusHandler;
  readonly getSequence: GetSequenceHandler;
  readonly listSequences: ListSequencesHandler;
  readonly triggerFollowUp: TriggerFollowUpHandler;
  readonly listMessages: ListMessagesHandler;
  readonly getMessage: GetMessageHandler;
  readonly dispatcher: DispatchDueMessagesHandler;
  readonly webhook: ProcessDeliveryWebhookHandler;
}

export class DefaultOutreachService implements OutreachService {
  constructor(private readonly handlers: OutreachServiceHandlers) {}

  createTemplate(tenantId: string, command: CreateTemplateCommand): Promise<MessageTemplateView> {
    return this.handlers.createTemplate.handle(tenantId, command);
  }

  updateTemplate(
    tenantId: string,
    templateId: string,
    command: UpdateTemplateCommand,
  ): Promise<MessageTemplateView> {
    return this.handlers.updateTemplate.handle(tenantId, templateId, command);
  }

  archiveTemplate(tenantId: string, templateId: string): Promise<MessageTemplateView> {
    return this.handlers.archiveTemplate.handle(tenantId, templateId);
  }

  getTemplate(tenantId: string, templateId: string): Promise<MessageTemplateView> {
    return this.handlers.getTemplate.handle(tenantId, templateId);
  }

  listTemplates(
    tenantId: string,
    query: ListTemplatesQuery = {},
  ): Promise<readonly MessageTemplateView[]> {
    return this.handlers.listTemplates.handle(tenantId, query);
  }

  createSequence(tenantId: string, command: CreateSequenceCommand): Promise<SequenceView> {
    return this.handlers.createSequence.handle(tenantId, command);
  }

  updateSequenceStatus(
    tenantId: string,
    sequenceId: string,
    action: SequenceStatusAction,
  ): Promise<SequenceView> {
    return this.handlers.updateSequenceStatus.handle(tenantId, sequenceId, action);
  }

  getSequence(tenantId: string, sequenceId: string): Promise<SequenceView> {
    return this.handlers.getSequence.handle(tenantId, sequenceId);
  }

  listSequences(
    tenantId: string,
    query: ListSequencesQuery = {},
  ): Promise<readonly SequenceView[]> {
    return this.handlers.listSequences.handle(tenantId, query);
  }

  triggerFollowUp(
    tenantId: string,
    command: TriggerFollowUpCommand,
  ): Promise<TriggerFollowUpResult> {
    return this.handlers.triggerFollowUp.handle(tenantId, command);
  }

  listMessages(
    tenantId: string,
    query: ListMessagesQuery = {},
  ): Promise<readonly OutboundMessageView[]> {
    return this.handlers.listMessages.handle(tenantId, query);
  }

  getMessage(tenantId: string, messageId: string): Promise<OutboundMessageView> {
    return this.handlers.getMessage.handle(tenantId, messageId);
  }

  dispatchDue(options: DispatchDueOptions = {}): Promise<DispatchSummaryView> {
    return this.handlers.dispatcher.dispatchDue(options);
  }

  processDeliveryWebhook(input: WebhookVerificationInput): Promise<DeliveryWebhookView> {
    return this.handlers.webhook.handle(input);
  }
}
