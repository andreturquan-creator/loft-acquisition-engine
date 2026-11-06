import type { Router } from 'express';
import type {
  AppModule,
  Logger,
  ModuleContext,
  ModuleHealth,
  RequestAuthorizationGuards,
} from '../../shared/index.js';
import type { LeadLookup } from '../discovery/index.js';
import type { TenantVerificationService } from '../tenant/index.js';
import {
  LeadCapturedEventConsumer,
  type LeadCapturedConsumerSummary,
} from './application/lead-captured-consumer.js';
import { ScoreLeadHandler } from './application/commands/score-lead.handler.js';
import { UpdateScoringConfigurationHandler } from './application/commands/update-scoring-configuration.handler.js';
import {
  DefaultLeadScoringService,
  type LeadScoringService,
} from './application/lead-scoring-service.js';
import { GetEvaluationHandler } from './application/queries/get-evaluation.handler.js';
import { GetLeadAnalyticsHandler } from './application/queries/get-lead-analytics.handler.js';
import { GetScoringConfigurationHandler } from './application/queries/get-scoring-configuration.handler.js';
import { ListEvaluationsHandler } from './application/queries/list-evaluations.handler.js';
import { TenantGuard } from './application/tenant-guard.js';
import { SCORING_ENGINE, SCORING_RUBRIC_VERSION } from './domain/scoring.js';
import { DiscoveryLeadDirectory } from './infrastructure/discovery-lead-directory.js';
import { PostgresInboundEventRepository } from './infrastructure/postgres-inbound-event-repository.js';
import { PostgresLeadScoringRepository } from './infrastructure/postgres-lead-scoring-repository.js';
import { createAiEngineRouter } from './interface/http/ai-engine.routes.js';

const MODULE_NAME = 'ai-engine' as const;
const MOUNT_PATH = '/ai-engine' as const;
const CONSUMER_NAME = 'ai-engine.lead-captured';
const HEALTH_FAILURE_THRESHOLD = 5;

export interface AiEngineConsumerOptions {
  readonly intervalMs: number;
  readonly batchSize: number;
  readonly maxAttempts: number;
  readonly baseRetryDelayMs: number;
  readonly maxRetryDelayMs: number;
  /**
   * When false, `start()` does not schedule a tick. The end-to-end pipeline
   * test drives `consumeLeadCapturedOnce()` explicitly so the asynchronous
   * chain stays deterministic.
   */
  readonly autoStart?: boolean;
}

export interface AiEngineModuleOptions {
  /**
   * Public tenant verification contract. Using only this keeps the ai-engine out
   * of tenant-owned tables and internals.
   */
  readonly tenantVerification: TenantVerificationService;
  /**
   * Public discovery lead lookup contract. It is the only way the ai-engine
   * resolves a lead; `discovery.leads` is never queried directly.
   */
  readonly leadLookup: LeadLookup;
  /** Inbound `discovery.lead.captured` consumer posture. */
  readonly scoringConsumer?: AiEngineConsumerOptions;
}

const DEFAULT_CONSUMER_OPTIONS: AiEngineConsumerOptions = {
  // One second keeps the asynchronous capture -> scoring hop inside the
  // three-second speed-to-lead budget even when the next outreach tick is
  // almost a full interval away.
  intervalMs: 1_000,
  batchSize: 25,
  maxAttempts: 5,
  baseRetryDelayMs: 30_000,
  maxRetryDelayMs: 3_600_000,
};

/**
 * AI engine bounded context.
 *
 * Owns: deterministic lead-warmth scoring, tenant scoring configuration,
 * evaluation history and lead-score analytics.
 * Owns schema: ai_engine.*
 * Public surface: `src/modules/ai-engine/index.ts`.
 *
 * Construction performs no I/O: repositories, handlers and the router are wired
 * but no query happens until a request or lifecycle hook needs it.
 */
export class AiEngineModule implements AppModule {
  readonly name = MODULE_NAME;
  readonly mountPath = MOUNT_PATH;
  readonly router: Router;

  private readonly logger: Logger;
  private readonly service: LeadScoringService;
  private readonly consumer: LeadCapturedEventConsumer;
  private readonly consumerOptions: AiEngineConsumerOptions;
  private readonly guards: RequestAuthorizationGuards | undefined;
  private started = false;
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<void> | undefined;
  private registration: Router | undefined;
  private readonly consumerState = {
    consecutiveFailures: 0,
    lastRunAt: null as Date | null,
    lastError: null as string | null,
  };

  constructor(context: ModuleContext, options: AiEngineModuleOptions) {
    this.logger = context.logger;
    this.guards = context.guards;
    this.consumerOptions = options.scoringConsumer ?? DEFAULT_CONSUMER_OPTIONS;

    const repository = new PostgresLeadScoringRepository(context.database);
    const leadDirectory = new DiscoveryLeadDirectory(options.leadLookup);
    const tenantGuard = new TenantGuard(options.tenantVerification);

    this.service = new DefaultLeadScoringService(
      new ScoreLeadHandler(repository, leadDirectory, tenantGuard, context.logger),
      new GetEvaluationHandler(repository, tenantGuard),
      new ListEvaluationsHandler(repository, tenantGuard),
      new GetLeadAnalyticsHandler(repository, tenantGuard),
      new GetScoringConfigurationHandler(repository, tenantGuard),
      new UpdateScoringConfigurationHandler(repository, tenantGuard, context.logger),
    );

    this.consumer = new LeadCapturedEventConsumer({
      events: new PostgresInboundEventRepository(context.database),
      scoring: this.service,
      logger: context.logger,
      consumerName: CONSUMER_NAME,
      batchSize: this.consumerOptions.batchSize,
      retryPolicy: {
        maxAttempts: this.consumerOptions.maxAttempts,
        baseDelayMs: this.consumerOptions.baseRetryDelayMs,
        maxDelayMs: this.consumerOptions.maxRetryDelayMs,
      },
    });

    this.router = this.register();
  }

  /**
   * Drains one `discovery.lead.captured` batch. The public hook lets the
   * end-to-end test advance the asynchronous chain without waiting for a timer.
   */
  consumeLeadCapturedOnce(): Promise<LeadCapturedConsumerSummary> {
    return this.consumer.consumeOnce();
  }

  /**
   * Builds and memoizes the HTTP surface so pre-mounting and the `AppModule`
   * contract cannot register duplicate routes.
   */
  register(): Router {
    this.registration ??= createAiEngineRouter(this.service, this.guards);
    return this.registration;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;

    if (this.consumerOptions.autoStart !== false) {
      // The first tick waits for one interval: boot must not depend on the
      // outbox, and an idle process should not query it before traffic arrives.
      this.timer = setInterval(() => this.scheduleTick(), this.consumerOptions.intervalMs);
      this.timer.unref();
    }

    this.logger.info(
      {
        module: this.name,
        schema: 'ai_engine',
        mountPath: this.mountPath,
        scoringEngine: SCORING_ENGINE,
        rubricVersion: SCORING_RUBRIC_VERSION,
        consumer: {
          name: CONSUMER_NAME,
          intervalMs: this.consumerOptions.intervalMs,
          autoStart: this.consumerOptions.autoStart !== false,
        },
      },
      'ai-engine module started',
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
    this.logger.info({ module: this.name }, 'ai-engine module stopped');
  }

  health(): ModuleHealth {
    if (!this.started) {
      return { status: 'degraded', details: { reason: 'not-started' } };
    }

    const status =
      this.consumerState.consecutiveFailures >= HEALTH_FAILURE_THRESHOLD ? 'degraded' : 'up';

    return {
      status,
      details: {
        schema: 'ai_engine',
        scoringEngine: SCORING_ENGINE,
        rubricVersion: SCORING_RUBRIC_VERSION,
        scoringConsumer: {
          name: CONSUMER_NAME,
          lastRunAt: this.consumerState.lastRunAt?.toISOString() ?? null,
          consecutiveFailures: this.consumerState.consecutiveFailures,
          lastError: this.consumerState.lastError,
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
      await this.consumer.consumeOnce();
      this.consumerState.consecutiveFailures = 0;
      this.consumerState.lastRunAt = new Date();
      this.consumerState.lastError = null;
    } catch (error) {
      this.consumerState.consecutiveFailures += 1;
      this.consumerState.lastError =
        error instanceof Error ? error.message.slice(0, 200) : 'Unknown consumer error';
      this.logger.error(
        { err: error, module: this.name, failures: this.consumerState.consecutiveFailures },
        'ai-engine lead-captured consumer tick failed',
      );
    }
  }
}

export function createAiEngineModule(
  context: ModuleContext,
  options: AiEngineModuleOptions,
): AiEngineModule {
  return new AiEngineModule(context, options);
}
