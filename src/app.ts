import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express, { Router, type Express, type NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { Logger as PinoLogger } from 'pino';
import { pinoHttp } from 'pino-http';
import { ModuleManager, type ModuleHealthEntry } from './bootstrap/module-manager.js';
import { createModules } from './bootstrap/modules.js';
import { SERVICE_NAME, SERVICE_VERSION } from './config/constants.js';
import type { AppConfig } from './config/env.js';
import { createErrorHandler } from './infrastructure/http/error-handler.js';
import { PostgresAuditLogger } from './infrastructure/audit/postgres-audit-logger.js';
import { notFoundHandler } from './infrastructure/http/not-found.js';
import { requestContext } from './infrastructure/http/request-context.js';
import { createAuthenticationMiddleware } from './interface/http/middleware/auth.js';
import { createAuthorizationGuards } from './interface/http/middleware/rbac.js';
import { AppError } from './shared/domain/app-error.js';
import type { AppModule, MembershipVerifier } from './shared/index.js';
import type { Database } from './shared/ports/database.js';
import type { EventBus } from './shared/ports/event-bus.js';

export interface ApplicationDependencies {
  readonly config: AppConfig;
  readonly logger: PinoLogger;
  readonly database: Database;
  readonly eventBus: EventBus;
  /**
   * Pre-built module instances. The composition root creates them from config;
   * the end-to-end harness supplies modules wired to deterministic provider
   * adapters. When omitted, the standard registry is used.
   */
  readonly modules?: readonly AppModule[];
}

export type ReadinessStatus = 'up' | 'degraded' | 'down';

export interface ReadinessReport {
  readonly status: ReadinessStatus;
  readonly checks: {
    readonly database: { readonly status: 'up' | 'down' };
    readonly modules: readonly ModuleHealthEntry[];
  };
  readonly timestamp: string;
}

/**
 * Aggregate health response: process liveness plus dependency/module readiness.
 * It is intentionally shaped like `ReadinessReport` plus service identity so a
 * single probe can drive both dashboards and load balancers.
 */
export interface HealthReport extends ReadinessReport {
  readonly service: string;
  readonly version: string;
  readonly uptimeSeconds: number;
}

export interface Application {
  readonly express: Express;
  /** Modules actually mounted, in canonical order. */
  readonly modules: readonly AppModule[];
  start(): Promise<void>;
  stop(): Promise<void>;
  readiness(): Promise<ReadinessReport>;
}

function createPinoHttp(logger: PinoLogger) {
  return pinoHttp({
    logger,
    genReqId: (request) => {
      const requestId = request.headers['x-request-id'];
      if (typeof requestId === 'string' && requestId.length > 0) {
        return requestId;
      }
      if (Array.isArray(requestId) && requestId[0] !== undefined) {
        return requestId[0];
      }
      return randomUUID();
    },
    autoLogging: {
      ignore: (request) =>
        request.url === '/health' ||
        request.url === '/health/live' ||
        request.url === '/health/ready',
    },
    customLogLevel: (_request, response, error) => {
      if (error !== undefined || response.statusCode >= 500) {
        return 'error';
      }
      if (response.statusCode >= 400) {
        return 'warn';
      }
      return 'info';
    },
  });
}

/**
 * Composition root for the HTTP application.
 *
 * It wires infrastructure adapters into the module registry, mounts each
 * module's router under the API prefix, and exposes health probes. Modules are
 * started only by `start()`, so constructing an application performs no I/O.
 */
export function createApp(dependencies: ApplicationDependencies): Application {
  const { config, logger, database, eventBus } = dependencies;

  const guards = createAuthorizationGuards();
  const audit = new PostgresAuditLogger(database, logger);
  const modules =
    dependencies.modules ??
    createModules(
      { logger, database, eventBus, guards, audit },
      config.modules.enabled,
      config.integrations.stripe,
      config.integrations.facebook,
      config.integrations.outreach,
      config.privacy,
    );

  const moduleManager = new ModuleManager(modules, logger);

  const tenantModule = modules.find((module) => module.name === 'tenant');
  const membership = (tenantModule as { readonly membership?: MembershipVerifier } | undefined)
    ?.membership;

  if (
    config.auth.mode !== 'development' &&
    config.auth.membershipRequired &&
    membership === undefined
  ) {
    throw new Error('AUTH_REQUIRE_MEMBERSHIP requires the tenant module to be enabled');
  }

  const authenticate = createAuthenticationMiddleware({
    config: config.auth,
    logger,
    ...(membership === undefined ? {} : { membership }),
  });

  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.server.trustProxy ? 1 : false);
  app.set('json escape', true);

  app.use(requestContext);
  app.use(createPinoHttp(logger));
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );

  if (config.http.corsOrigins.length > 0) {
    app.use(
      cors({
        origin: [...config.http.corsOrigins],
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: [
          'authorization',
          'content-type',
          'idempotency-key',
          'stripe-signature',
          'x-request-id',
        ],
        exposedHeaders: ['x-request-id'],
        maxAge: 86_400,
        optionsSuccessStatus: 204,
      }),
    );
  }

  async function readiness(): Promise<ReadinessReport> {
    let databaseStatus: 'up' | 'down' = 'down';

    try {
      await database.ping();
      databaseStatus = 'up';
    } catch (error) {
      logger.error({ err: error }, 'database readiness check failed');
    }

    const modules = await moduleManager.health();
    const hasDownModule = modules.some((module) => module.status === 'down');
    const hasDegradedModule = modules.some((module) => module.status === 'degraded');
    const status: ReadinessStatus =
      databaseStatus === 'down' || hasDownModule ? 'down' : hasDegradedModule ? 'degraded' : 'up';

    return {
      status,
      checks: {
        database: { status: databaseStatus },
        modules,
      },
      timestamp: new Date().toISOString(),
    };
  }

  app.get('/health', async (_request, response) => {
    const report = await readiness();
    const body: HealthReport = {
      ...report,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      uptimeSeconds: Math.floor(process.uptime()),
    };

    response
      .status(report.status === 'down' ? 503 : 200)
      .setHeader('cache-control', 'no-store')
      .json(body);
  });

  app.get('/health/live', (_request, response) => {
    response
      .status(200)
      .setHeader('cache-control', 'no-store')
      .json({
        status: 'ok',
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        uptimeSeconds: Math.floor(process.uptime()),
      });
  });

  app.get('/health/ready', async (_request, response) => {
    const report = await readiness();
    response
      .status(report.status === 'down' ? 503 : 200)
      .setHeader('cache-control', 'no-store')
      .json(report);
  });

  const apiRouter = Router();

  apiRouter.get('/', (_request, response) => {
    response.status(200).setHeader('cache-control', 'no-store').json({
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      apiPrefix: config.server.apiPrefix,
      modules: moduleManager.names(),
    });
  });

  // Authentication runs once, before every module router. Public webhook and
  // health routes are recognised inside the middleware; everything else gets a
  // cryptographically verified principal or a 401.
  moduleManager.mount(apiRouter);

  const apiRateLimiter = rateLimit({
    windowMs: config.http.rateLimitWindowMs,
    limit: config.http.rateLimitMax,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_request, _response, next: NextFunction) => {
      next(
        new AppError('Too many requests; retry later', {
          statusCode: 429,
          code: 'RATE_LIMITED',
        }),
      );
    },
  });

  app.use(
    config.server.apiPrefix,
    apiRateLimiter,
    // Authentication runs before body parsing so an unauthenticated request
    // cannot spend CPU or memory on a large JSON payload. Public webhooks are
    // recognised by path and still get their raw body captured below.
    authenticate,
    express.json({
      limit: config.http.bodyLimit,
      type: ['application/json', 'application/*+json'],
      verify: (request, _response, buffer) => {
        request.rawBody = Buffer.from(buffer);
      },
    }),
    apiRouter,
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return {
    express: app,
    modules,
    async start() {
      await moduleManager.start();
    },
    async stop() {
      await moduleManager.stop();
    },
    readiness,
  };
}
