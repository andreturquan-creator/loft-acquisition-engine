import type { ModuleName } from './module-name.js';
import type { Database } from '../ports/database.js';
import type { EventBus } from '../ports/event-bus.js';
import type { Logger } from '../ports/logger.js';
import type { RequestAuthorizationGuards } from '../auth/guards.js';
import type { AuditLogger } from '../ports/audit.js';
import type { Router } from 'express';

export type HealthStatus = 'up' | 'degraded' | 'down';

export interface ModuleHealth {
  readonly status: HealthStatus;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * The composition root depends only on this contract. A module's concrete
 * classes, repositories and tables remain private to its folder.
 */
export interface AppModule {
  readonly name: ModuleName;
  readonly mountPath: `/${string}`;
  readonly router: Router;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
  health(): Promise<ModuleHealth> | ModuleHealth;
}

export interface ModuleContext {
  readonly logger: Logger;
  readonly database: Database;
  readonly eventBus: EventBus;
  /**
   * Authorization seam supplied by the composition root. Optional so isolated
   * module tests can construct a context without the platform gateway; when it
   * is absent the module uses `permitAllGuards`. Application assembly always
   * injects the real guards.
   */
  readonly guards?: RequestAuthorizationGuards;
  /**
   * Append-only audit seam. Optional so isolated module tests can construct a
   * context without persistence; application assembly always injects it.
   */
  readonly audit?: AuditLogger;
}

export type ModuleFactory = (context: ModuleContext) => AppModule;
