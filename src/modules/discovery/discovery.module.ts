import type { Router } from 'express';
import type {
  AppModule,
  Logger,
  ModuleContext,
  ModuleHealth,
  RequestAuthorizationGuards,
} from '../../shared/index.js';
import type { TenantVerificationService } from '../tenant/index.js';
import type { FacebookMarketingGateway } from './application/ports/facebook-gateway.js';
import { DefaultDiscoveryService, type DiscoveryService } from './application/discovery-service.js';
import type { LeadContact, LeadContactLookup } from './application/lead-contact-lookup.js';
import type { LeadLookup, LeadLookupResult } from './application/lead-lookup.js';
import { AesGcmTokenCipher } from './infrastructure/aes-gcm-token-cipher.js';
import { FacebookMarketingAdapter } from './infrastructure/facebook-marketing-adapter.js';
import { PostgresDiscoveryRepository } from './infrastructure/postgres-discovery-repository.js';
import { PostgresLeadContactLookup } from './infrastructure/postgres-lead-contact-lookup.js';
import { PostgresLeadLookup } from './infrastructure/postgres-lead-lookup.js';
import { createDiscoveryRouter } from './interface/http/discovery.routes.js';

const MODULE_NAME = 'discovery' as const;
const MOUNT_PATH = '/discovery' as const;

/**
 * Facebook settings injected by the composition root. The module never reads
 * `process.env` or the global config object.
 */
export interface FacebookIntegrationOptions {
  readonly appId?: string;
  readonly appSecret?: string;
  readonly webhookVerifyToken?: string;
  readonly graphBaseUrl?: string;
  readonly apiVersion?: string;
  readonly timeoutMs?: number;
  /**
   * Base64-encoded 32-byte AES-256-GCM key used to encrypt Page access tokens
   * at rest. Required in production when the module is enabled.
   */
  readonly tokenEncryptionKey?: string;
}

export interface DiscoveryModuleOptions {
  /**
   * Public tenant verification contract. Using only this keeps discovery out of
   * tenant-owned tables and internals.
   */
  readonly tenantVerification: TenantVerificationService;
  readonly facebook: FacebookIntegrationOptions;
  /**
   * Test/embedding seam. Production builds the Graph adapter from `facebook`;
   * the end-to-end harness injects a deterministic transport instead of making
   * network calls.
   */
  readonly facebookGateway?: FacebookMarketingGateway;
}

/**
 * Discovery bounded context.
 *
 * Owns: Facebook ad account connections, campaign metrics cache and lead intake.
 * Owns schema: discovery.*
 * Public surface: `src/modules/discovery/index.ts`.
 *
 * Construction performs no I/O: repositories, adapters and the router are wired
 * but no query or network call happens until a request or lifecycle hook needs
 * it.
 */
export class DiscoveryModule implements AppModule, LeadLookup, LeadContactLookup {
  readonly name = MODULE_NAME;
  readonly mountPath = MOUNT_PATH;
  readonly router: Router;

  private readonly logger: Logger;
  private readonly service: DiscoveryService;
  private readonly guards: RequestAuthorizationGuards | undefined;
  private readonly leadLookup: LeadLookup;
  private readonly leadContactLookup: LeadContactLookup;
  private readonly providerConfigured: boolean;
  private readonly webhookConfigured: boolean;
  private readonly vaultConfigured: boolean;
  private started = false;
  private registration: Router | undefined;

  constructor(context: ModuleContext, options: DiscoveryModuleOptions) {
    this.logger = context.logger;
    this.guards = context.guards;

    const cipher = AesGcmTokenCipher.fromBase64Key(options.facebook.tokenEncryptionKey);
    const gateway =
      options.facebookGateway ??
      new FacebookMarketingAdapter({
        appId: options.facebook.appId,
        appSecret: options.facebook.appSecret,
        webhookVerifyToken: options.facebook.webhookVerifyToken,
        graphBaseUrl: options.facebook.graphBaseUrl,
        apiVersion: options.facebook.apiVersion,
        timeoutMs: options.facebook.timeoutMs,
      });

    this.vaultConfigured = cipher.configured;
    this.providerConfigured =
      options.facebook.appId !== undefined && options.facebook.appSecret !== undefined;
    this.webhookConfigured =
      options.facebook.appSecret !== undefined && options.facebook.webhookVerifyToken !== undefined;

    this.service = new DefaultDiscoveryService(
      new PostgresDiscoveryRepository(context.database),
      gateway,
      cipher,
      options.tenantVerification,
      context.eventBus,
      context.logger,
    );
    this.leadLookup = new PostgresLeadLookup(context.database);
    this.leadContactLookup = new PostgresLeadContactLookup(context.database);
    this.router = this.register();
  }

  /**
   * Read-only lead projection for other bounded contexts. It is exposed on the
   * module (the composition root injects it into consumers) rather than through
   * the HTTP surface, so lead PII never becomes a cross-context API.
   */
  findLead(tenantId: string, leadId: string): Promise<LeadLookupResult | undefined> {
    return this.leadLookup.findLead(tenantId, leadId);
  }

  /**
   * Contact-bearing projection for the outreach module. It is exposed on the
   * module instance (not over HTTP) so lead PII never becomes a network API of
   * the discovery context.
   */
  findLeadContact(tenantId: string, leadId: string): Promise<LeadContact | undefined> {
    return this.leadContactLookup.findLeadContact(tenantId, leadId);
  }

  /**
   * Builds and memoizes the HTTP surface so pre-mounting and the `AppModule`
   * contract cannot register duplicate routes.
   */
  register(): Router {
    this.registration ??= createDiscoveryRouter(this.service, this.guards);
    return this.registration;
  }

  start(): void {
    this.started = true;
    this.logger.info(
      {
        module: this.name,
        schema: 'discovery',
        mountPath: this.mountPath,
        providerConfigured: this.providerConfigured,
        webhookConfigured: this.webhookConfigured,
        vaultConfigured: this.vaultConfigured,
      },
      'discovery module started',
    );
  }

  stop(): void {
    this.started = false;
    this.logger.info({ module: this.name }, 'discovery module stopped');
  }

  health(): ModuleHealth {
    return this.started
      ? {
          status: 'up',
          details: {
            schema: 'discovery',
            providerConfigured: this.providerConfigured,
            webhookConfigured: this.webhookConfigured,
            vaultConfigured: this.vaultConfigured,
          },
        }
      : { status: 'degraded', details: { reason: 'not-started' } };
  }
}

export function createDiscoveryModule(
  context: ModuleContext,
  options: DiscoveryModuleOptions,
): DiscoveryModule {
  return new DiscoveryModule(context, options);
}
