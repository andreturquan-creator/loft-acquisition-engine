import type { Router } from 'express';
import type {
  AppModule,
  Logger,
  MembershipVerifier,
  ModuleContext,
  ModuleHealth,
  RequestAuthorizationGuards,
} from '../../shared/index.js';
import {
  DefaultTenantService,
  type TenantDirectory,
  type TenantDirectoryEntry,
  type TenantService,
  type TenantVerificationService,
} from './application/tenant-service.js';
import type { TenantVerification } from './domain/tenant-verification.js';
import { PostgresMembershipRepository } from './infrastructure/postgres-membership-repository.js';
import { PostgresTenantRepository } from './infrastructure/postgres-tenant-repository.js';
import { createTenantRouter } from './interface/http/tenant.routes.js';

const MODULE_NAME = 'tenant' as const;
const MOUNT_PATH = '/tenants' as const;

/**
 * Tenant bounded context.
 *
 * Owns: organizations, users, memberships, roles and tenant lifecycle.
 * Owns schema: tenant.*
 * Public surface: `src/modules/tenant/index.ts`.
 *
 * Construction performs no I/O: it wires the repository, application service
 * and router so `ModuleManager` can mount the module before startup. Resource
 * acquisition would belong in `start()`.
 */
export class TenantModule implements AppModule, TenantVerificationService, TenantDirectory {
  readonly name = MODULE_NAME;
  readonly mountPath = MOUNT_PATH;
  readonly router: Router;

  /**
   * Membership façade consumed by the API gateway. Keeping it here preserves
   * schema ownership: the gateway asks the tenant context for the role and
   * never queries `tenant.*` itself.
   */
  readonly membership: MembershipVerifier;

  private readonly logger: Logger;
  private readonly service: TenantService;
  private readonly guards: RequestAuthorizationGuards | undefined;
  private started = false;
  private registration: Router | undefined;

  constructor(context: ModuleContext) {
    this.logger = context.logger;
    this.guards = context.guards;
    const repository = new PostgresTenantRepository(context.database);
    const memberships = new PostgresMembershipRepository(context.database);
    this.service = new DefaultTenantService(
      repository,
      context.eventBus,
      context.logger,
      context.audit,
    );
    this.membership = {
      verify: (tenantId, userId) => memberships.find(tenantId, userId),
    };
    this.router = this.register();
  }

  /**
   * Builds the module's HTTP surface. The composition root receives the router
   * through the `AppModule` contract; calling this explicitly is supported and
   * idempotent, which prevents duplicate route registration during previews or
   * tests that mount a module router directly.
   */
  register(): Router {
    this.registration ??= createTenantRouter(this.service, this.guards);
    return this.registration;
  }

  /**
   * Implements the public verification contract other contexts (today:
   * billing) may consume. It intentionally exposes only the verification
   * result, never tenant administration use cases or the aggregate.
   */
  async verify(tenantId: string): Promise<TenantVerification> {
    return this.service.verify(tenantId);
  }

  /**
   * Slug-addressed tenant projection for the public enquiry endpoint. It
   * exposes the organisation that owns a marketing slug and nothing else.
   */
  resolveBySlug(slug: string): Promise<TenantDirectoryEntry | undefined> {
    return this.service.resolveBySlug(slug);
  }

  start(): void {
    this.started = true;
    this.logger.info(
      {
        module: this.name,
        schema: 'tenant',
        mountPath: this.mountPath,
      },
      'tenant module started',
    );
  }

  stop(): void {
    this.started = false;
    this.logger.info({ module: this.name }, 'tenant module stopped');
  }

  health(): ModuleHealth {
    return this.started
      ? { status: 'up', details: { schema: 'tenant' } }
      : { status: 'degraded', details: { reason: 'not-started' } };
  }
}

export function createTenantModule(context: ModuleContext): TenantModule {
  return new TenantModule(context);
}
