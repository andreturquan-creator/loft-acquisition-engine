import type { Router } from 'express';
import type {
  AppModule,
  Logger,
  ModuleContext,
  ModuleHealth,
  RequestAuthorizationGuards,
} from '../../shared/index.js';
import type { LeadContactLookup } from '../discovery/index.js';
import type { TenantVerificationService } from '../tenant/index.js';
import { DispatchDueMessagesHandler } from './application/commands/dispatch-messages.handler.js';
import { EnrollLeadHandler } from './application/commands/enroll-lead.handler.js';
import { ProcessDeliveryWebhookHandler } from './application/commands/process-delivery-webhook.handler.js';
import { ProcessDueSequencesHandler } from './application/commands/process-due-sequences.handler.js';
import {
  ArchiveTemplateHandler,
  CreateTemplateHandler,
  UpdateTemplateHandler,
} from './application/commands/template-commands.js';
import {
  CreateSequenceHandler,
  UpdateSequenceStatusHandler,
} from './application/commands/sequence-commands.js';
import { TriggerFollowUpHandler } from './application/commands/trigger-follow-up.handler.js';
import {
  LeadScoredEventConsumer,
  type ConsumerRunSummary,
} from './application/lead-scored-consumer.js';
import type { MessagingGateway } from './application/ports/messaging-gateway.js';
import { DefaultOutreachService, type OutreachService } from './application/outreach-service.js';
import { OutreachScheduler } from './application/outreach-scheduler.js';
import { GetMessageHandler, ListMessagesHandler } from './application/queries/message-queries.js';
import {
  GetSequenceHandler,
  ListSequencesHandler,
} from './application/queries/sequence-queries.js';
import {
  GetTemplateHandler,
  ListTemplatesHandler,
} from './application/queries/template-queries.js';
import { TenantGuard } from './application/tenant-guard.js';
import type { Channel } from './domain/channel.js';
import { createSendingWindow } from './domain/zoned-time.js';
import { CompositeMessagingGateway } from './infrastructure/composite-messaging-gateway.js';
import { DiscoveryLeadDirectory } from './infrastructure/discovery-lead-directory.js';
import { PostgresDeliveryRepository } from './infrastructure/postgres-delivery-repository.js';
import { PostgresIntegrationEventRepository } from './infrastructure/postgres-integration-event-repository.js';
import { PostgresMessageTemplateRepository } from './infrastructure/postgres-message-template-repository.js';
import { PostgresOutboundMessageRepository } from './infrastructure/postgres-outbound-message-repository.js';
import { PostgresSequenceRepository } from './infrastructure/postgres-sequence-repository.js';
import type { ProviderAdapter } from './infrastructure/provider-adapter.js';
import { SendGridEmailGateway } from './infrastructure/sendgrid-email-gateway.js';
import { TwilioSmsGateway } from './infrastructure/twilio-sms-gateway.js';
import { WhatsAppCloudGateway } from './infrastructure/whatsapp-cloud-gateway.js';
import { createOutreachRouter } from './interface/http/outreach.routes.js';

const MODULE_NAME = 'outreach' as const;
const MOUNT_PATH = '/outreach' as const;
const CONSUMER_NAME = 'outreach.lead-scored';
const HEALTH_FAILURE_THRESHOLD = 5;

export type OutreachChannel = 'email' | 'sms' | 'whatsapp';

export interface OutreachEmailProviderOptions {
  readonly apiKey?: string;
  readonly fromAddress?: string;
  readonly fromName: string;
  readonly webhookVerificationKey?: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

export interface OutreachSmsProviderOptions {
  readonly accountSid?: string;
  readonly authToken?: string;
  readonly fromNumber?: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
}

export interface OutreachWhatsAppProviderOptions {
  readonly phoneNumberId?: string;
  readonly accessToken?: string;
  readonly appSecret?: string;
  readonly verifyToken?: string;
  readonly baseUrl: string;
  readonly apiVersion: string;
  readonly timeoutMs: number;
}

export interface OutreachProviderOptions {
  /** Channels enabled for this deployment; a disabled channel fails closed. */
  readonly enabledChannels: readonly OutreachChannel[];
  readonly email: OutreachEmailProviderOptions;
  readonly sms: OutreachSmsProviderOptions;
  readonly whatsapp: OutreachWhatsAppProviderOptions;
}

export interface OutreachDispatchOptions {
  readonly intervalMs: number;
  readonly batchSize: number;
  readonly leaseMs: number;
  readonly maxAttempts: number;
  readonly baseRetryDelayMs: number;
  readonly maxRetryDelayMs: number;
}

export interface OutreachQuietHoursOptions {
  readonly startMinute: number;
  readonly endMinute: number;
  readonly timeZone: string;
}

export interface OutreachModuleOptions {
  /** Public tenant verification contract; outreach never reads tenant tables. */
  readonly tenantVerification: TenantVerificationService;
  /** Public discovery contact façade; the only way outreach resolves a lead. */
  readonly leadContacts: LeadContactLookup;
  readonly providers: OutreachProviderOptions;
  readonly dispatch: OutreachDispatchOptions;
  /** Default `{{senderName}}` value for templates. */
  readonly senderName: string;
  /** Quiet hours applied to messages outside a sequence's own window. */
  readonly quietHours: OutreachQuietHoursOptions;
  readonly dailyLimit: number;
  readonly now?: () => Date;
  /**
   * Test/embedding seam. Production composes the configured email/SMS/WhatsApp
   * adapters; the end-to-end harness injects a deterministic gateway so no
   * message leaves the process.
   */
  readonly messagingGateway?: MessagingGateway;
  /**
   * When false, `start()` does not acquire the dispatch timer. The end-to-end
   * pipeline test drives `consumeLeadScoredOnce()` explicitly.
   */
  readonly autoStart?: boolean;
}

interface ModuleHealthState {
  consecutiveFailures: number;
  lastRunAt: Date | null;
  lastError: string | null;
  lastSent: number;
  lastFailed: number;
}

/**
 * Outreach bounded context.
 *
 * Owns: message templates, cadences, enrolments, dispatch and delivery state.
 * Owns schema: `outreach.*`
 * Public surface: `src/modules/outreach/index.ts`.
 *
 * Construction performs no I/O: repositories, provider adapters, handlers and
 * the router are wired, but no query or network call happens until `start()` or
 * an HTTP request. `start()` acquires the dispatch timer; `stop()` releases it
 * and waits for any in-flight tick so shutdown cannot abandon a message between
 * the provider call and its audit row.
 */
export class OutreachModule implements AppModule {
  readonly name = MODULE_NAME;
  readonly mountPath = MOUNT_PATH;
  readonly router: Router;

  private readonly logger: Logger;
  private readonly service: OutreachService;
  private readonly gateway: MessagingGateway;
  private readonly consumer: LeadScoredEventConsumer;
  private readonly scheduler: OutreachScheduler;
  private readonly guards: RequestAuthorizationGuards | undefined;
  private readonly autoStart: boolean;
  private readonly intervalMs: number;
  private readonly configuredChannels: readonly Channel[];
  private readonly providerPosture: Readonly<Record<Channel, boolean>>;
  private readonly now: () => Date;
  private readonly healthState: ModuleHealthState = {
    consecutiveFailures: 0,
    lastRunAt: null,
    lastError: null,
    lastSent: 0,
    lastFailed: 0,
  };

  private started = false;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<void> | undefined;
  private registration: Router | undefined;

  constructor(context: ModuleContext, options: OutreachModuleOptions) {
    this.logger = context.logger;
    this.guards = context.guards;
    this.autoStart = options.autoStart !== false;
    this.now = options.now ?? (() => new Date());
    this.intervalMs = options.dispatch.intervalMs;

    const email = new SendGridEmailGateway({ ...options.providers.email });
    const sms = new TwilioSmsGateway({ ...options.providers.sms });
    const whatsapp = new WhatsAppCloudGateway({ ...options.providers.whatsapp });
    const providers: readonly ProviderAdapter[] = [email, sms, whatsapp];

    const gateway =
      options.messagingGateway ??
      new CompositeMessagingGateway({
        enabledChannels: options.providers.enabledChannels,
        providers,
      });
    this.gateway = gateway;
    this.configuredChannels = gateway.configuredChannels;
    this.providerPosture = {
      email: gateway.configuredChannels.includes('email'),
      sms: gateway.configuredChannels.includes('sms'),
      whatsapp: gateway.configuredChannels.includes('whatsapp'),
    };

    const tenantGuard = new TenantGuard(options.tenantVerification);
    const leadDirectory = new DiscoveryLeadDirectory(options.leadContacts);
    const templates = new PostgresMessageTemplateRepository(context.database);
    const sequences = new PostgresSequenceRepository(context.database);
    const messages = new PostgresOutboundMessageRepository(context.database);
    const deliveries = new PostgresDeliveryRepository(context.database);
    const events = new PostgresIntegrationEventRepository(context.database);
    const defaultSendingWindow = createSendingWindow(options.quietHours);
    const retryPolicy = {
      maxAttempts: options.dispatch.maxAttempts,
      baseDelayMs: options.dispatch.baseRetryDelayMs,
      maxDelayMs: options.dispatch.maxRetryDelayMs,
    };

    const dispatcher = new DispatchDueMessagesHandler({
      messages,
      sequences,
      leads: leadDirectory,
      deliveries,
      gateway,
      tenantGuard,
      logger: context.logger,
      retryPolicy,
      leaseMs: options.dispatch.leaseMs,
      defaultSendingWindow,
      defaultDailyLimit: options.dailyLimit,
      now: this.now,
    });

    const enrollLead = new EnrollLeadHandler({
      sequences,
      templates,
      messages,
      leads: leadDirectory,
      tenantGuard,
      dispatcher,
      logger: context.logger,
      senderName: options.senderName,
      maxAttempts: options.dispatch.maxAttempts,
      now: this.now,
    });

    const consumer = new LeadScoredEventConsumer({
      events,
      enrollLead,
      logger: context.logger,
      consumerName: CONSUMER_NAME,
      batchSize: options.dispatch.batchSize,
      maxAttempts: options.dispatch.maxAttempts,
      retryPolicy,
      now: this.now,
    });
    this.consumer = consumer;

    const processDueSequences = new ProcessDueSequencesHandler({
      sequences,
      templates,
      messages,
      leads: leadDirectory,
      tenantGuard,
      logger: context.logger,
      senderName: options.senderName,
      maxAttempts: options.dispatch.maxAttempts,
      now: this.now,
    });

    this.scheduler = new OutreachScheduler(
      consumer,
      processDueSequences,
      dispatcher,
      context.logger,
    );

    this.service = new DefaultOutreachService({
      createTemplate: new CreateTemplateHandler(templates, tenantGuard, context.logger, this.now),
      updateTemplate: new UpdateTemplateHandler(templates, tenantGuard, context.logger, this.now),
      archiveTemplate: new ArchiveTemplateHandler(templates, tenantGuard, context.logger, this.now),
      getTemplate: new GetTemplateHandler(templates, tenantGuard),
      listTemplates: new ListTemplatesHandler(templates, tenantGuard),
      createSequence: new CreateSequenceHandler(
        sequences,
        templates,
        tenantGuard,
        context.logger,
        this.now,
      ),
      updateSequenceStatus: new UpdateSequenceStatusHandler(
        sequences,
        tenantGuard,
        context.logger,
        this.now,
      ),
      getSequence: new GetSequenceHandler(sequences, tenantGuard),
      listSequences: new ListSequencesHandler(sequences, tenantGuard),
      triggerFollowUp: new TriggerFollowUpHandler({
        templates,
        messages,
        leads: leadDirectory,
        tenantGuard,
        dispatcher,
        logger: context.logger,
        senderName: options.senderName,
        defaultSendingWindow,
        defaultDailyLimit: options.dailyLimit,
        maxAttempts: options.dispatch.maxAttempts,
        now: this.now,
      }),
      listMessages: new ListMessagesHandler(messages, tenantGuard),
      getMessage: new GetMessageHandler(messages, tenantGuard),
      dispatcher,
      webhook: new ProcessDeliveryWebhookHandler({
        gateway,
        deliveries,
        messages,
        sequences,
        logger: context.logger,
        now: this.now,
      }),
    });

    this.router = this.register();
  }

  /**
   * Builds and memoizes the HTTP surface so pre-mounting and the `AppModule`
   * contract cannot register duplicate routes.
   */
  register(): Router {
    this.registration ??= createOutreachRouter({
      service: this.service,
      gateway: this.gateway,
      logger: this.logger,
      ...(this.guards === undefined ? {} : { guards: this.guards }),
    });
    return this.registration;
  }

  /**
   * Processes one outbox batch for `ai-engine.lead.scored` without waiting for
   * the next scheduler tick. Used by the end-to-end pipeline test to make the
   * asynchronous chain deterministic.
   */
  consumeLeadScoredOnce(): Promise<ConsumerRunSummary> {
    return this.consumer.consumeOnce();
  }

  /** Runs the full scheduler cycle (consume, due sequences, dispatch) once. */
  runSchedulerOnce(): Promise<unknown> {
    return this.scheduler.runOnce();
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;

    if (this.autoStart) {
      // The first tick is scheduled rather than awaited: startup must stay fast,
      // and a slow consumer is a dispatch concern, not a boot failure.
      this.scheduleTick();
      this.timer = setInterval(() => this.scheduleTick(), this.intervalMs);
      this.timer.unref();
    }

    this.logger.info(
      {
        module: this.name,
        schema: 'outreach',
        mountPath: this.mountPath,
        enabledChannels: this.configuredChannels,
        intervalMs: this.intervalMs,
        autoStart: this.autoStart,
      },
      'outreach module started',
    );
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    const inflight = this.inflight;
    this.inflight = undefined;
    if (inflight !== undefined) {
      await inflight;
    }

    this.logger.info({ module: this.name }, 'outreach module stopped');
  }

  health(): ModuleHealth {
    if (!this.started) {
      return { status: 'degraded', details: { reason: 'not-started' } };
    }

    const status =
      this.healthState.consecutiveFailures >= HEALTH_FAILURE_THRESHOLD ? 'degraded' : 'up';

    return {
      status,
      details: {
        schema: 'outreach',
        enabledChannels: this.configuredChannels,
        providers: this.providerPosture,
        dispatch: {
          intervalMs: this.intervalMs,
          lastRunAt: this.healthState.lastRunAt?.toISOString() ?? null,
          consecutiveFailures: this.healthState.consecutiveFailures,
          lastError: this.healthState.lastError,
          lastSent: this.healthState.lastSent,
          lastFailed: this.healthState.lastFailed,
        },
      },
    };
  }

  private scheduleTick(): void {
    if (!this.started || this.inflight !== undefined) {
      return;
    }

    this.inflight = this.runTick().finally(() => {
      this.inflight = undefined;
    });
  }

  private async runTick(): Promise<void> {
    try {
      const result = await this.scheduler.runOnce();
      this.healthState.consecutiveFailures = 0;
      this.healthState.lastRunAt = this.now();
      this.healthState.lastError = null;
      this.healthState.lastSent = result.dispatch.sent;
      this.healthState.lastFailed = result.dispatch.failed;
    } catch (error) {
      this.healthState.consecutiveFailures += 1;
      this.healthState.lastError =
        error instanceof Error ? error.message.slice(0, 200) : 'Unknown scheduler error';
      this.logger.error(
        { err: error, module: this.name, failures: this.healthState.consecutiveFailures },
        'outreach scheduler tick failed',
      );
    }
  }
}

export function createOutreachModule(
  context: ModuleContext,
  options: OutreachModuleOptions,
): OutreachModule {
  return new OutreachModule(context, options);
}
