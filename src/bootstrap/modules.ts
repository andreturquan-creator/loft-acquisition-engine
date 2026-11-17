import type { AppModule, ModuleContext, ModuleName } from '../shared/index.js';
import { MODULE_ORDER } from '../shared/index.js';
import type { AppConfig } from '../config/env.js';
import { PostgresLeadErasure } from '../infrastructure/erasure/postgres-lead-erasure.js';
import { createAiEngineModule } from '../modules/ai-engine/index.js';
import { createBillingModule, type BillingStripeOptions } from '../modules/billing/index.js';
import { createCrmModule } from '../modules/crm/index.js';
import {
  createDiscoveryModule,
  type DiscoveryModule,
  type FacebookIntegrationOptions,
} from '../modules/discovery/index.js';
import { createOutreachModule } from '../modules/outreach/index.js';
import { createTenantModule } from '../modules/tenant/index.js';

export type OutreachIntegrationOptions = AppConfig['integrations']['outreach'];

export interface PrivacyOptions {
  /** Optional pepper for pseudonymising first-party enquiry IPs. */
  readonly intakeHashSalt?: string;
  /** Months a first-party enquiry is retained before redaction. */
  readonly leadRetentionMonths?: number;
}

/**
 * Fallback used only when the registry is constructed without integration
 * settings (tests, scripts and embedding). It enables no channel, so outreach
 * cannot send anything until the composition root injects real configuration.
 */
const DISABLED_OUTREACH: OutreachIntegrationOptions = {
  channels: [],
  senderName: 'your loft conversion team',
  email: { fromName: 'Loft Conversions', baseUrl: 'https://api.sendgrid.com', timeoutMs: 15_000 },
  sms: { baseUrl: 'https://api.twilio.com', timeoutMs: 15_000 },
  whatsapp: {
    baseUrl: 'https://graph.facebook.com',
    apiVersion: 'v21.0',
    timeoutMs: 15_000,
  },
  quietHours: { startMinute: 20 * 60, endMinute: 8 * 60, timeZone: 'Europe/London' },
  dailyLimit: 50,
  dispatch: {
    intervalMs: 5000,
    batchSize: 25,
    leaseMs: 60_000,
    maxAttempts: 5,
    baseRetryDelayMs: 30_000,
    maxRetryDelayMs: 3_600_000,
  },
};

/**
 * Static module registry.
 *
 * Factories receive the runtime `ModuleContext` (logger, database, event bus),
 * so the `AppModule` array is instantiated per application instance instead of
 * being a process-wide singleton. That keeps tests, workers and later entry
 * points independent while canonical ordering stays in one place.
 *
 * Integration settings are injected as explicit arguments; modules never read
 * the global config object.
 *
 * Dynamic filesystem loading is intentionally avoided: the dependency graph
 * stays explicit, reviewable and bundler-friendly.
 */
export function createModules(
  context: ModuleContext,
  enabled: readonly ModuleName[] = MODULE_ORDER,
  stripe: BillingStripeOptions = {},
  facebook: FacebookIntegrationOptions = {},
  outreach: OutreachIntegrationOptions | undefined = undefined,
  privacy: PrivacyOptions = {},
): readonly AppModule[] {
  const enabledNames = new Set(enabled);

  if (enabledNames.has('billing') && !enabledNames.has('tenant')) {
    throw new Error('The billing module requires the tenant module to be enabled');
  }
  if (enabledNames.has('discovery') && !enabledNames.has('tenant')) {
    throw new Error('The discovery module requires the tenant module to be enabled');
  }
  if (enabledNames.has('ai-engine') && !enabledNames.has('tenant')) {
    throw new Error('The ai-engine module requires the tenant module to be enabled');
  }
  if (enabledNames.has('ai-engine') && !enabledNames.has('discovery')) {
    throw new Error('The ai-engine module requires the discovery module to be enabled');
  }
  if (enabledNames.has('outreach') && !enabledNames.has('tenant')) {
    throw new Error('The outreach module requires the tenant module to be enabled');
  }
  if (enabledNames.has('outreach') && !enabledNames.has('discovery')) {
    throw new Error('The outreach module requires the discovery module to be enabled');
  }
  if (enabledNames.has('crm') && !enabledNames.has('tenant')) {
    throw new Error('The crm module requires the tenant module to be enabled');
  }
  if (enabledNames.has('crm') && !enabledNames.has('discovery')) {
    throw new Error('The crm module requires the discovery module to be enabled');
  }

  const tenantModule = enabledNames.has('tenant') ? createTenantModule(context) : undefined;
  let discoveryModule: DiscoveryModule | undefined;
  const modules: AppModule[] = [];

  for (const name of MODULE_ORDER) {
    if (!enabledNames.has(name)) {
      continue;
    }

    if (name === 'tenant') {
      if (tenantModule !== undefined) {
        modules.push(tenantModule);
      }
      continue;
    }

    if (name === 'billing') {
      if (tenantModule === undefined) {
        throw new Error('The billing module requires the tenant module to be enabled');
      }
      modules.push(
        createBillingModule(context, {
          tenantVerification: tenantModule,
          stripe,
        }),
      );
      continue;
    }

    if (name === 'discovery') {
      if (tenantModule === undefined) {
        throw new Error('The discovery module requires the tenant module to be enabled');
      }
      discoveryModule = createDiscoveryModule(context, {
        tenantVerification: tenantModule,
        tenantDirectory: tenantModule,
        facebook,
        erasure: new PostgresLeadErasure(context.database),
        // Expired enquiries are redacted hourly without operator action.
        retentionSweepIntervalMs: 3_600_000,
        ...(privacy.intakeHashSalt === undefined ? {} : { intakeHashSalt: privacy.intakeHashSalt }),
        ...(privacy.leadRetentionMonths === undefined
          ? {}
          : { retentionMonths: privacy.leadRetentionMonths }),
      });
      modules.push(discoveryModule);
      continue;
    }

    if (name === 'ai-engine') {
      if (tenantModule === undefined || discoveryModule === undefined) {
        throw new Error('The ai-engine module requires the tenant and discovery modules');
      }
      modules.push(
        createAiEngineModule(context, {
          tenantVerification: tenantModule,
          leadLookup: discoveryModule,
        }),
      );
      continue;
    }

    if (name === 'outreach') {
      if (tenantModule === undefined || discoveryModule === undefined) {
        throw new Error('The outreach module requires the tenant and discovery modules');
      }
      const settings = outreach ?? DISABLED_OUTREACH;
      modules.push(
        createOutreachModule(context, {
          tenantVerification: tenantModule,
          leadContacts: discoveryModule,
          providers: {
            enabledChannels: settings.channels,
            email: settings.email,
            sms: settings.sms,
            whatsapp: settings.whatsapp,
          },
          dispatch: settings.dispatch,
          senderName: settings.senderName,
          quietHours: settings.quietHours,
          dailyLimit: settings.dailyLimit,
        }),
      );
      continue;
    }

    if (name === 'crm') {
      if (tenantModule === undefined || discoveryModule === undefined) {
        throw new Error('The crm module requires the tenant and discovery modules');
      }
      modules.push(
        createCrmModule(context, {
          tenantVerification: tenantModule,
          leadDirectory: discoveryModule,
          campaignPerformance: discoveryModule,
        }),
      );
      continue;
    }

    const unreachable: never = name;
    throw new Error(`Unhandled module: ${String(unreachable)}`);
  }

  return modules;
}
