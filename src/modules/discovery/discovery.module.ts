import type { Router } from 'express';
import type {
  AppModule,
  Logger,
  ModuleContext,
  ModuleHealth,
  RequestAuthorizationGuards,
} from '../../shared/index.js';
import type { TenantDirectory, TenantVerificationService } from '../tenant/index.js';
import type { LeadErasureSink } from '../../shared/ports/lead-erasure.js';
import type {
  CampaignPerformanceLookup,
  CampaignPerformanceSnapshot,
} from './application/campaign-performance.js';
import type { CrmLeadDirectory, CrmLeadSummary } from './application/crm-lead-directory.js';
import type { FacebookMarketingGateway } from './application/ports/facebook-gateway.js';
import { DefaultDiscoveryService, type DiscoveryService } from './application/discovery-service.js';
import type { LeadContact, LeadContactLookup } from './application/lead-contact-lookup.js';
import type { LeadLookup, LeadLookupResult } from './application/lead-lookup.js';
import { AesGcmTokenCipher } from './infrastructure/aes-gcm-token-cipher.js';
import { FacebookMarketingAdapter } from './infrastructure/facebook-marketing-adapter.js';
import { PostgresCampaignPerformance } from './infrastructure/postgres-campaign-performance.js';
import { PostgresCrmLeadDirectory } from './infrastructure/postgres-crm-lead-directory.js';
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
   * Scrubs personal data from contexts that store their own copy of a lead.
   * Injected by the composition root; discovery never touches their schemas.
   */
  readonly erasure?: LeadErasureSink;
  /**
   * How often the scheduled retention sweep runs, in milliseconds. `0` or
   * omitted disables it, which is what tests want; a deployment sets an
   * interval so expired enquiries are redacted without operator action.
   */
  readonly retentionSweepIntervalMs?: number;
  /**
   * Test/embedding seam. Production builds the Graph adapter from `facebook`;
   * the end-to-end harness injects a deterministic transport instead of making
   * network calls.
   */
  readonly facebookGateway?: FacebookMarketingGateway;
  /**
   * Slug resolver for the public homeowner form. When absent the intake
   * endpoint fails closed with 503 rather than guessing a tenant.
   */
  readonly tenantDirectory?: TenantDirectory;
  /** First-party enquiry retention period. Defaults to 24 months. */
  readonly retentionMonths?: number;
  /**
   * Optional pepper for pseudonymising the enquiry IP. Without it no IP is
   * stored at all.
   */
  readonly intakeHashSalt?: string;
  /** Deterministic clock for tests. */
  readonly now?: () => Date;
}

/**
 * Discovery bounded context.
 *
 * Owns: Facebook ad account connections, campaign metrics cache, first-party
 * marketing campaigns and lead intake.
 * Owns schema: discovery.*
 * Public surface: `src/modules/discovery/index.ts`.
 *
 * Construction performs no I/O: repositories, adapters and the router are wired
 * but no query or network call happens until a request or lifecycle hook needs
 * it.
 */
export class DiscoveryModule
  implements AppModule, LeadLookup, LeadContactLookup, CrmLeadDirectory, CampaignPerformanceLookup
{
  readonly name = MODULE_NAME;
  readonly mountPath = MOUNT_PATH;
  readonly router: Router;

  private readonly logger: Logger;
  private readonly service: DiscoveryService;
  private readonly guards: RequestAuthorizationGuards | undefined;
  private readonly leadLookup: LeadLookup;
  private readonly leadContactLookup: LeadContactLookup;
  private readonly crmLeadDirectory: CrmLeadDirectory;
  private readonly campaignPerformance: CampaignPerformanceLookup;
  private readonly intakeHashSalt: string | undefined;
  private readonly providerConfigured: boolean;
  private readonly webhookConfigured: boolean;
  private readonly vaultConfigured: boolean;
  private started = false;
  private registration: Router | undefined;
  private readonly retentionSweepIntervalMs: number;
  private retentionTimer: NodeJS.Timeout | undefined;
  private retentionLastRun: { tenants: number; redacted: number; at: string } | undefined;
  private retentionLastError: string | undefined;

  constructor(context: ModuleContext, options: DiscoveryModuleOptions) {
    this.logger = context.logger;
    this.guards = context.guards;
    this.intakeHashSalt = options.intakeHashSalt;
    this.retentionSweepIntervalMs = options.retentionSweepIntervalMs ?? 0;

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
      {
        ...(options.tenantDirectory === undefined
          ? {}
          : { tenantDirectory: options.tenantDirectory }),
        ...(context.audit === undefined ? {} : { audit: context.audit }),
        ...(options.retentionMonths === undefined
          ? {}
          : { retentionMonths: options.retentionMonths }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.erasure === undefined ? {} : { erasure: options.erasure }),
      },
    );
    this.leadLookup = new PostgresLeadLookup(context.database);
    this.leadContactLookup = new PostgresLeadContactLookup(context.database);
    this.crmLeadDirectory = new PostgresCrmLeadDirectory(context.database);
    this.campaignPerformance = new PostgresCampaignPerformance(context.database);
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

  /** Lead projection for the CRM context (contact details plus qualification). */
  listCrmLeads(tenantId: string, limit: number): Promise<readonly CrmLeadSummary[]> {
    return this.crmLeadDirectory.listCrmLeads(tenantId, limit);
  }

  findCrmLead(tenantId: string, leadId: string): Promise<CrmLeadSummary | undefined> {
    return this.crmLeadDirectory.findCrmLead(tenantId, leadId);
  }

  /** Campaign spend projection for the acquisition dashboard. */
  getPerformance(tenantId: string): Promise<CampaignPerformanceSnapshot> {
    return this.campaignPerformance.getPerformance(tenantId);
  }

  /**
   * Builds and memoizes the HTTP surface so pre-mounting and the `AppModule`
   * contract cannot register duplicate routes.
   */
  register(): Router {
    this.registration ??= createDiscoveryRouter(this.service, this.guards, {
      ...(this.intakeHashSalt === undefined ? {} : { intakeHashSalt: this.intakeHashSalt }),
    });
    return this.registration;
  }

  start(): void {
    this.started = true;
    if (this.retentionSweepIntervalMs > 0) {
      this.retentionTimer = setInterval(() => {
        void this.runRetentionSweep();
      }, this.retentionSweepIntervalMs);
      // Do not hold the event loop open purely for a housekeeping timer.
      this.retentionTimer.unref?.();
    }
    this.logger.info(
      {
        module: this.name,
        schema: 'discovery',
        mountPath: this.mountPath,
        providerConfigured: this.providerConfigured,
        webhookConfigured: this.webhookConfigured,
        vaultConfigured: this.vaultConfigured,
        retentionSweepIntervalMs: this.retentionSweepIntervalMs,
      },
      'discovery module started',
    );
  }

  /**
   * One retention sweep. Failures are recorded and logged rather than thrown:
   * the timer must survive a transient database problem and retry on the next
   * tick, and operators need the last outcome visible in `health()`.
   */
  private async runRetentionSweep(): Promise<void> {
    try {
      const result = await this.service.runRetentionSweep();
      this.retentionLastRun = { ...result, at: new Date().toISOString() };
      this.retentionLastError = undefined;
    } catch (error) {
      this.retentionLastError = error instanceof Error ? error.message : String(error);
      this.logger.error({ err: error }, 'retention sweep failed; will retry next interval');
    }
  }

  stop(): void {
    this.started = false;
    if (this.retentionTimer !== undefined) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = undefined;
    }
    this.logger.info({ module: this.name }, 'discovery module stopped');
  }

  health(): ModuleHealth {
    const retention = {
      intervalMs: this.retentionSweepIntervalMs,
      ...(this.retentionLastRun === undefined ? {} : { lastRun: this.retentionLastRun }),
      ...(this.retentionLastError === undefined ? {} : { lastError: this.retentionLastError }),
    };

    return this.started
      ? {
          status: 'up',
          details: {
            schema: 'discovery',
            providerConfigured: this.providerConfigured,
            webhookConfigured: this.webhookConfigured,
            vaultConfigured: this.vaultConfigured,
            retention,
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
