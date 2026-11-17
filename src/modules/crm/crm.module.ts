import type { Router } from 'express';
import type {
  AppModule,
  Logger,
  ModuleContext,
  ModuleHealth,
  RequestAuthorizationGuards,
} from '../../shared/index.js';
import type { CampaignPerformanceLookup, CrmLeadDirectory } from '../discovery/index.js';
import type { TenantVerificationService } from '../tenant/index.js';
import { DefaultCrmService, type CrmService } from './application/crm-service.js';
import { PostgresCrmRepository } from './infrastructure/postgres-crm-repository.js';
import { createCrmRouter } from './interface/http/crm.routes.js';

const MODULE_NAME = 'crm' as const;
const MOUNT_PATH = '/crm' as const;

export interface CrmModuleOptions {
  /** Tenant eligibility contract. */
  readonly tenantVerification: TenantVerificationService;
  /** Tenant-scoped lead projection owned by discovery. */
  readonly leadDirectory: CrmLeadDirectory;
  /** Campaign spend projection owned by discovery. */
  readonly campaignPerformance: CampaignPerformanceLookup;
}

/**
 * CRM bounded context.
 *
 * Owns: commercial pipeline stages and history, appointments, quotations and
 * deals.
 * Owns schema: crm.*
 * Public surface: `src/modules/crm/index.ts`.
 *
 * It never reads another context's tables: leads arrive through the discovery
 * facade and tenant eligibility through the tenant facade. Construction
 * performs no I/O.
 */
export class CrmModule implements AppModule {
  readonly name = MODULE_NAME;
  readonly mountPath = MOUNT_PATH;
  readonly router: Router;

  private readonly logger: Logger;
  private readonly service: CrmService;
  private readonly guards: RequestAuthorizationGuards | undefined;
  private started = false;
  private registration: Router | undefined;

  constructor(context: ModuleContext, options: CrmModuleOptions) {
    this.logger = context.logger;
    this.guards = context.guards;
    this.service = new DefaultCrmService(
      new PostgresCrmRepository(context.database),
      options.leadDirectory,
      options.campaignPerformance,
      options.tenantVerification,
      context.eventBus,
      context.logger,
      context.audit,
    );
    this.router = this.register();
  }

  register(): Router {
    this.registration ??= createCrmRouter(this.service, this.guards);
    return this.registration;
  }

  start(): void {
    this.started = true;
    this.logger.info(
      { module: this.name, schema: 'crm', mountPath: this.mountPath },
      'crm module started',
    );
  }

  stop(): void {
    this.started = false;
    this.logger.info({ module: this.name }, 'crm module stopped');
  }

  health(): ModuleHealth {
    return this.started
      ? { status: 'up', details: { schema: 'crm' } }
      : { status: 'degraded', details: { reason: 'not-started' } };
  }
}

export function createCrmModule(context: ModuleContext, options: CrmModuleOptions): CrmModule {
  return new CrmModule(context, options);
}
