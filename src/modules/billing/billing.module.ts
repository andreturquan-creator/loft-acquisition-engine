import type { Router } from 'express';
import type {
  AppModule,
  Logger,
  ModuleContext,
  ModuleHealth,
  RequestAuthorizationGuards,
} from '../../shared/index.js';
import type { TenantVerificationService } from '../tenant/index.js';
import { DefaultBillingService, type BillingService } from './application/billing-service.js';
import { PostgresBillingRepository } from './infrastructure/postgres-billing-repository.js';
import { StripeBillingGateway } from './infrastructure/stripe-billing-gateway.js';
import { createBillingRouter } from './interface/http/billing.routes.js';

const MODULE_NAME = 'billing' as const;
const MOUNT_PATH = '/billing' as const;

/**
 * Stripe settings injected by the composition root. The billing module never
 * reads `process.env` or the global config object directly.
 */
export interface BillingStripeOptions {
  readonly secretKey?: string;
  readonly webhookSecret?: string;
  readonly checkoutSuccessUrl?: string;
  readonly checkoutCancelUrl?: string;
}

export interface BillingModuleOptions {
  /**
   * Public tenant verification contract. Using this (and only this) keeps the
   * billing context out of tenant-owned tables and internals.
   */
  readonly tenantVerification: TenantVerificationService;
  readonly stripe: BillingStripeOptions;
}

/**
 * Billing bounded context.
 *
 * Owns: plans, subscriptions, Stripe customer mapping, invoice projection and
 * webhook idempotency.
 * Owns schema: billing.*
 * Public surface: `src/modules/billing/index.ts`.
 *
 * Construction performs no I/O; the Stripe client and repositories are wired
 * but no network call or query happens until a request or lifecycle hook needs
 * it.
 */
export class BillingModule implements AppModule {
  readonly name = MODULE_NAME;
  readonly mountPath = MOUNT_PATH;
  readonly router: Router;

  private readonly logger: Logger;
  private readonly service: BillingService;
  private readonly guards: RequestAuthorizationGuards | undefined;
  private readonly providerConfigured: boolean;
  private readonly checkoutConfigured: boolean;
  private started = false;
  private registration: Router | undefined;

  constructor(context: ModuleContext, options: BillingModuleOptions) {
    this.logger = context.logger;
    this.guards = context.guards;
    this.providerConfigured =
      options.stripe.secretKey !== undefined && options.stripe.webhookSecret !== undefined;
    this.checkoutConfigured =
      this.providerConfigured &&
      options.stripe.checkoutSuccessUrl !== undefined &&
      options.stripe.checkoutCancelUrl !== undefined;
    this.service = new DefaultBillingService(
      new PostgresBillingRepository(context.database),
      new StripeBillingGateway(options.stripe),
      options.tenantVerification,
      context.eventBus,
      context.logger,
      options.stripe.checkoutSuccessUrl,
      options.stripe.checkoutCancelUrl,
    );
    this.router = this.register();
  }

  /**
   * Builds and memoizes the HTTP surface so pre-mounting and the `AppModule`
   * contract cannot register duplicate routes.
   */
  register(): Router {
    this.registration ??= createBillingRouter(this.service, this.guards);
    return this.registration;
  }

  start(): void {
    this.started = true;
    this.logger.info(
      {
        module: this.name,
        schema: 'billing',
        mountPath: this.mountPath,
        providerConfigured: this.providerConfigured,
        checkoutConfigured: this.checkoutConfigured,
      },
      'billing module started',
    );
  }

  stop(): void {
    this.started = false;
    this.logger.info({ module: this.name }, 'billing module stopped');
  }

  health(): ModuleHealth {
    return this.started
      ? {
          status: 'up',
          details: {
            schema: 'billing',
            providerConfigured: this.providerConfigured,
            checkoutConfigured: this.checkoutConfigured,
          },
        }
      : { status: 'degraded', details: { reason: 'not-started' } };
  }
}

export function createBillingModule(
  context: ModuleContext,
  options: BillingModuleOptions,
): BillingModule {
  return new BillingModule(context, options);
}
