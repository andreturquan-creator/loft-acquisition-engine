import { config as loadEnvironment } from 'dotenv';

// Precedence: real environment variables > .env.local > .env, matching the
// operational scripts. `.env.local` is where a developer points DATABASE_URL at
// a local cluster without editing the shared `.env`.
loadEnvironment({ path: ['.env.local', '.env'], quiet: true });
import { createServer, type Server } from 'node:http';
import { createApp } from './app.js';
import { loadConfig } from './config/env.js';
import { PostgresDatabase } from './infrastructure/database/postgres-database.js';
import { InMemoryEventBus } from './infrastructure/events/in-memory-event-bus.js';
import { createLogger } from './infrastructure/logging/logger.js';

async function listen(server: Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function closeHttpServer(server: Server, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.closeAllConnections();
      reject(new Error(`HTTP server did not close within ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    server.close((error) => {
      clearTimeout(timer);
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });

    server.closeIdleConnections();
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config);
  const database = new PostgresDatabase(config.database, logger);
  const eventBus = new InMemoryEventBus(logger);
  const application = createApp({ config, logger, database, eventBus });
  const server = createServer(application.express);

  server.headersTimeout = 20_000;
  server.requestTimeout = config.server.requestTimeoutMs;
  server.keepAliveTimeout = 5_000;

  let shutdownPromise: Promise<void> | undefined;

  const shutdown = (reason: string, exitCode: number): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      logger.info({ reason, exitCode }, 'shutdown started');

      const forceExitTimer = setTimeout(() => {
        logger.fatal({ reason }, 'graceful shutdown timed out; forcing exit');
        process.exit(1);
      }, config.server.shutdownTimeoutMs);
      forceExitTimer.unref();

      if (server.listening) {
        try {
          await closeHttpServer(server, config.server.shutdownTimeoutMs);
          logger.info('HTTP server closed');
        } catch (error) {
          logger.error({ err: error }, 'failed to close HTTP server cleanly');
        }
      }

      try {
        await application.stop();
      } catch (error) {
        logger.error({ err: error }, 'failed to stop application modules');
      }

      try {
        await database.close();
        logger.info('database pool closed');
      } catch (error) {
        logger.error({ err: error }, 'failed to close database pool');
      }

      clearTimeout(forceExitTimer);
      logger.info({ reason }, 'shutdown complete');
      process.exit(exitCode);
    })();

    return shutdownPromise;
  };

  const handleFatalError = (error: unknown): void => {
    logger.fatal({ err: error }, 'fatal process error');
    void shutdown('fatal-error', 1);
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM', 0);
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT', 0);
  });
  process.once('uncaughtException', handleFatalError);
  process.once('unhandledRejection', handleFatalError);

  try {
    await application.start();
    await listen(server, config.server.port, config.server.host);

    logger.info(
      {
        environment: config.nodeEnv,
        host: config.server.host,
        port: config.server.port,
        apiPrefix: config.server.apiPrefix,
        modules: config.modules.enabled,
      },
      'HTTP server listening',
    );
  } catch (error) {
    logger.fatal({ err: error }, 'startup failed');
    await shutdown('startup-failure', 1);
  }
}

void main().catch((error: unknown) => {
  console.error('Fatal startup error:', error);
  process.exitCode = 1;
});
