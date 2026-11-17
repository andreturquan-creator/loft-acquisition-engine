import { createHmac } from 'node:crypto';
import pino, { type Logger as PinoLogger } from 'pino';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type Application } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { InMemoryEventBus } from '../../src/infrastructure/events/in-memory-event-bus.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseQueryResult,
} from '../../src/shared/ports/database.js';

// The development principal is confined to the development tenant. The
// multi-tenant cases below assert the edge behaviour: a caller can never
// address a tenant other than its own, whether that tenant exists or not.
const ACTIVE_TENANT_ID = '00000000-0000-4000-8000-000000000000';
const SUSPENDED_TENANT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const UNKNOWN_TENANT_ID = '11111111-2222-4333-8444-555555555555';
const SECOND_UNKNOWN_TENANT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const AD_ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const PAGE_ID = '123456789012345';
const APP_SECRET = 'facebook-app-secret';
const STRIPE_WEBHOOK_SECRET = 'whsec_loft_acquisition_engine';
const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');

interface QueryRecord {
  readonly sql: string;
  readonly params: readonly unknown[];
}

interface BuildOptions {
  readonly tenants?: readonly Record<string, unknown>[];
  readonly adAccounts?: readonly Record<string, unknown>[];
  readonly stripe?: {
    readonly secretKey?: string;
    readonly webhookSecret?: string;
  };
  readonly facebook?: {
    readonly appSecret?: string;
    readonly webhookVerifyToken?: string;
  };
  readonly captureLogs?: boolean;
}

interface ApplicationFixture {
  readonly application: Application;
  readonly database: RecordingDatabase;
  readonly logs: readonly Record<string, unknown>[];
}

function parameter(params: readonly unknown[], index: number): string {
  const value = params[index];
  return typeof value === 'string' ? value : '';
}

/**
 * Minimal stand-in for PostgreSQL. It answers only the statements the three
 * modules actually issue, so an unexpected query is visible as an empty result
 * and every statement is recorded for schema-isolation assertions.
 */
class RecordingDatabase implements Database {
  readonly queries: QueryRecord[] = [];

  private readonly tenants: ReadonlyMap<string, Record<string, unknown>>;
  private readonly adAccountsByPage: ReadonlyMap<string, Record<string, unknown>>;
  private readonly claimedWebhookEvents = new Set<string>();

  constructor(options: {
    tenants: readonly Record<string, unknown>[];
    adAccounts: readonly Record<string, unknown>[];
  }) {
    const tenants = new Map<string, Record<string, unknown>>();
    for (const tenant of options.tenants) {
      const id = tenant.id;
      if (typeof id === 'string') {
        tenants.set(id, tenant);
      }
    }
    this.tenants = tenants;

    const byPage = new Map<string, Record<string, unknown>>();
    for (const account of options.adAccounts) {
      const pageId = account.page_id;
      if (typeof pageId === 'string') {
        byPage.set(pageId, account);
      }
    }
    this.adAccountsByPage = byPage;
  }

  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<DatabaseQueryResult<Row>> {
    this.queries.push({ sql, params });
    const rows = this.rowsFor(sql, params);

    return Promise.resolve({ rows: rows as unknown as Row[], rowCount: rows.length });
  }

  transaction<Result>(work: (transaction: DatabaseExecutor) => Promise<Result>): Promise<Result> {
    return work(this);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  clear(): void {
    this.queries.length = 0;
  }

  private rowsFor(sql: string, params: readonly unknown[]): readonly Record<string, unknown>[] {
    if (/FROM\s+tenant\.organizations/i.test(sql) && /\bid\s*=\s*\$1/i.test(sql)) {
      const tenant = this.tenants.get(parameter(params, 0));
      return tenant === undefined ? [] : [tenant];
    }

    if (/FROM\s+discovery\.ad_accounts/i.test(sql)) {
      if (/page_id\s*=\s*\$1/i.test(sql)) {
        const account = this.adAccountsByPage.get(parameter(params, 0));
        return account === undefined ? [] : [account];
      }
      return [];
    }

    if (/FROM\s+discovery\.leads/i.test(sql)) {
      return [];
    }

    if (/INSERT\s+INTO\s+billing\.webhook_events/i.test(sql)) {
      const eventId = parameter(params, 0);
      if (this.claimedWebhookEvents.has(eventId)) {
        return [];
      }
      this.claimedWebhookEvents.add(eventId);
      return [{ stripe_event_id: eventId }];
    }

    return [];
  }
}

function tenantRow(id: string, status: 'active' | 'suspended'): Record<string, unknown> {
  return {
    id,
    slug: `tenant-${id.slice(0, 8)}`,
    name: 'Acme Lofts',
    status,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  };
}

function adAccountRow(): Record<string, unknown> {
  return {
    id: AD_ACCOUNT_ID,
    tenant_id: ACTIVE_TENANT_ID,
    provider: 'facebook',
    external_account_id: 'act_1234567890',
    account_name: 'Loft Ads',
    page_id: PAGE_ID,
    currency: 'GBP',
    timezone: 'Europe/London',
    access_token_ciphertext: 'v1:ciphertext',
    token_expires_at: null,
    status: 'active',
    last_synced_at: null,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  };
}

function buildEnvironment(options: BuildOptions): NodeJS.ProcessEnv {
  const stripe = options.stripe;
  const facebook = options.facebook;

  return {
    NODE_ENV: 'test',
    AUTH_MODE: 'development',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/loft_acquisition_test',
    LOG_LEVEL: 'silent',
    MODULES_ENABLED: 'tenant,billing,discovery',
    ...(stripe?.secretKey === undefined ? {} : { STRIPE_SECRET_KEY: stripe.secretKey }),
    ...(stripe?.webhookSecret === undefined ? {} : { STRIPE_WEBHOOK_SECRET: stripe.webhookSecret }),
    ...(facebook?.appSecret === undefined ? {} : { FACEBOOK_APP_SECRET: facebook.appSecret }),
    ...(facebook?.webhookVerifyToken === undefined
      ? {}
      : { FACEBOOK_WEBHOOK_VERIFY_TOKEN: facebook.webhookVerifyToken }),
  };
}

function createLogger(capture: boolean): {
  logger: PinoLogger;
  logs: Record<string, unknown>[];
} {
  const logs: Record<string, unknown>[] = [];

  if (!capture) {
    return { logger: pino({ level: 'silent' }), logs };
  }

  const destination = {
    write(line: string): void {
      for (const entry of line.split('\n')) {
        if (entry.trim().length > 0) {
          logs.push(JSON.parse(entry) as Record<string, unknown>);
        }
      }
    },
  };

  return { logger: pino({ level: 'info' }, destination), logs };
}

const running: Application[] = [];

function buildApplication(options: BuildOptions = {}): ApplicationFixture {
  const database = new RecordingDatabase({
    tenants: options.tenants ?? [],
    adAccounts: options.adAccounts ?? [],
  });
  const { logger, logs } = createLogger(options.captureLogs ?? false);

  const application = createApp({
    config: loadConfig(buildEnvironment(options)),
    logger,
    database,
    eventBus: new InMemoryEventBus(logger),
  });
  running.push(application);

  return { application, database, logs };
}

function touchedSchemas(database: RecordingDatabase): string[] {
  const schemas = new Set<string>();

  for (const { sql } of database.queries) {
    for (const match of sql.matchAll(/\b(?:FROM|INTO|UPDATE)\s+([a-z_]+)\.([a-z_]+)/gi)) {
      const schema = match[1];
      if (schema !== undefined) {
        schemas.add(schema);
      }
    }
  }

  return [...schemas].sort();
}

function moduleLog(logs: readonly Record<string, unknown>[], message: string): unknown[] {
  return logs.filter((entry) => entry.msg === message).map((entry) => entry.module);
}

function signStripe(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1_000);
  const signature = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${signature}`;
}

function signFacebook(payload: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.stop();
  }
});

describe('module integration: tenant + billing + discovery', () => {
  it('constructs without I/O and serves liveness before the modules start', async () => {
    const { application, database } = buildApplication();

    expect(database.queries).toEqual([]);

    const response = await request(application.express).get('/health/live');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      service: 'loft-acquisition-engine',
      version: '0.1.0',
    });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(database.queries).toEqual([]);
  });

  it('reports degraded readiness before start and healthy readiness after start', async () => {
    const { application } = buildApplication();

    const before = await application.readiness();
    expect(before.status).toBe('degraded');
    expect(before.checks.database.status).toBe('up');
    expect(before.checks.modules).toEqual([
      { name: 'tenant', status: 'degraded', details: { reason: 'not-started' } },
      { name: 'billing', status: 'degraded', details: { reason: 'not-started' } },
      { name: 'discovery', status: 'degraded', details: { reason: 'not-started' } },
    ]);

    const degradedProbe = await request(application.express).get('/health/ready');
    expect(degradedProbe.status).toBe(200);
    expect(degradedProbe.body.status).toBe('degraded');

    await application.start();

    const healthy = await request(application.express).get('/health');
    expect(healthy.status).toBe(200);
    expect(healthy.body.status).toBe('up');
    expect(healthy.body.checks.database.status).toBe('up');
    expect(healthy.body.checks.modules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'tenant', status: 'up' }),
        expect.objectContaining({ name: 'billing', status: 'up' }),
        expect.objectContaining({ name: 'discovery', status: 'up' }),
      ]),
    );
    expect(healthy.body.checks.modules).toHaveLength(3);
    expect(healthy.body.uptimeSeconds).toBeTypeOf('number');

    const ready = await request(application.express).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('up');
  });

  it('mounts exactly the enabled modules behind the configured API prefix', async () => {
    const { application } = buildApplication();
    await application.start();

    const index = await request(application.express).get('/api/v1');
    expect(index.status).toBe(200);
    expect(index.body).toMatchObject({
      service: 'loft-acquisition-engine',
      apiPrefix: '/api/v1',
      modules: ['tenant', 'billing', 'discovery'],
    });

    const mounts = [
      { path: 'tenants', module: 'tenant' },
      { path: 'billing', module: 'billing' },
      { path: 'discovery', module: 'discovery' },
    ] as const;

    for (const mount of mounts) {
      const status = await request(application.express).get(`/api/v1/${mount.path}/status`);
      expect(status.status).toBe(200);
      expect(status.body).toEqual({ module: mount.module, status: 'loaded' });
    }

    for (const disabled of ['ai-engine', 'outreach']) {
      const response = await request(application.express).get(`/api/v1/${disabled}/status`);
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
    }
  });

  it('starts in canonical order, stops in reverse order and is idempotent', async () => {
    const { application, logs } = buildApplication({ captureLogs: true });

    await application.start();
    await application.start();

    expect(moduleLog(logs, 'module started')).toEqual(['tenant', 'billing', 'discovery']);

    const ready = await request(application.express).get('/health/ready');
    expect(ready.body.status).toBe('up');

    await application.stop();
    await application.stop();

    expect(moduleLog(logs, 'module stopped')).toEqual(['discovery', 'billing', 'tenant']);

    const afterStop = await request(application.express).get('/health/ready');
    expect(afterStop.status).toBe(200);
    expect(afterStop.body.status).toBe('degraded');
    expect(afterStop.body.checks.modules).toEqual([
      expect.objectContaining({ name: 'tenant', status: 'degraded' }),
      expect.objectContaining({ name: 'billing', status: 'degraded' }),
      expect.objectContaining({ name: 'discovery', status: 'degraded' }),
    ]);
  });

  it('refuses another tenant at the edge without cross-schema reads', async () => {
    const { application, database } = buildApplication();
    await application.start();

    const entitlement = await request(application.express).get(
      `/api/v1/billing/tenants/${UNKNOWN_TENANT_ID}/entitlement`,
    );

    // Tenant identity comes from the principal, never the URL. A tenant that is
    // not the caller's is refused before billing is consulted at all.
    expect(entitlement.status).toBe(403);
    expect(entitlement.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
    expect(touchedSchemas(database)).toEqual([]);

    database.clear();

    const leads = await request(application.express).get(
      `/api/v1/discovery/tenants/${UNKNOWN_TENANT_ID}/leads`,
    );

    expect(leads.status).toBe(403);
    expect(leads.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
    expect(touchedSchemas(database)).toEqual([]);
  });

  it('answers each consumer through the facade and keeps their schemas isolated', async () => {
    const { application, database } = buildApplication({
      tenants: [tenantRow(ACTIVE_TENANT_ID, 'active')],
    });
    await application.start();

    const entitlement = await request(application.express).get(
      `/api/v1/billing/tenants/${ACTIVE_TENANT_ID}/entitlement`,
    );

    expect(entitlement.status).toBe(200);
    expect(entitlement.body).toEqual({ allowed: false, reason: 'no_subscription' });
    expect(touchedSchemas(database)).toEqual(['billing', 'tenant']);
    expect(database.queries.some((query) => /FROM\s+billing\.subscriptions/i.test(query.sql))).toBe(
      true,
    );

    database.clear();

    const leads = await request(application.express).get(
      `/api/v1/discovery/tenants/${ACTIVE_TENANT_ID}/leads`,
    );

    expect(leads.status).toBe(200);
    expect(leads.body).toEqual({ leads: [] });
    expect(touchedSchemas(database)).toEqual(['discovery', 'tenant']);
    expect(database.queries.some((query) => /FROM\s+billing\./i.test(query.sql))).toBe(false);

    database.clear();

    const accounts = await request(application.express).get(
      `/api/v1/discovery/tenants/${ACTIVE_TENANT_ID}/ad-accounts`,
    );

    expect(accounts.status).toBe(200);
    expect(accounts.body).toEqual({ adAccounts: [] });
    expect(touchedSchemas(database)).toEqual(['discovery', 'tenant']);
  });

  it('refuses cross-tenant writes before any provider or billing side effect', async () => {
    const { application, database } = buildApplication({
      tenants: [tenantRow(SUSPENDED_TENANT_ID, 'suspended')],
    });
    await application.start();

    const checkout = await request(application.express)
      .post(`/api/v1/billing/tenants/${SUSPENDED_TENANT_ID}/checkout`)
      .send({ planCode: 'growth' });

    expect(checkout.status).toBe(403);
    expect(checkout.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
    expect(touchedSchemas(database)).toEqual([]);

    database.clear();

    const connect = await request(application.express)
      .post(`/api/v1/discovery/tenants/${SUSPENDED_TENANT_ID}/ad-accounts`)
      .send({
        code: 'oauth-authorization-code',
        redirectUri: 'https://app.example.com/oauth/facebook/callback',
      });

    // Refused at the edge (not 503), proving the tenant scope check runs before
    // the Facebook adapter, which is not configured in this fixture.
    expect(connect.status).toBe(403);
    expect(connect.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
    expect(touchedSchemas(database)).toEqual([]);
    expect(database.queries.some((query) => /INSERT\s+INTO\s+discovery\./i.test(query.sql))).toBe(
      false,
    );

    database.clear();

    const reads = await request(application.express).get(
      `/api/v1/discovery/tenants/${SUSPENDED_TENANT_ID}/leads`,
    );
    expect(reads.status).toBe(403);
    expect(reads.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
  });

  it('rejects malformed tenant ids at the HTTP edge without a query', async () => {
    const { application, database } = buildApplication({
      tenants: [tenantRow(ACTIVE_TENANT_ID, 'active')],
    });
    await application.start();

    const billing = await request(application.express).get(
      '/api/v1/billing/tenants/not-a-uuid/entitlement',
    );
    expect(billing.status).toBe(400);
    expect(billing.body).toMatchObject({ code: 'INVALID_TENANT_ID' });

    const discovery = await request(application.express).get(
      '/api/v1/discovery/tenants/not-a-uuid/leads',
    );
    expect(discovery.status).toBe(400);
    expect(discovery.body).toMatchObject({ code: 'INVALID_TENANT_ID' });

    expect(database.queries).toEqual([]);
  });

  it('fails closed for Stripe webhooks and deduplicates the ledger claim', async () => {
    const { application, database } = buildApplication({
      stripe: {
        secretKey: 'sk_test_loft_acquisition_engine',
        webhookSecret: STRIPE_WEBHOOK_SECRET,
      },
    });
    await application.start();

    const unsigned = await request(application.express)
      .post('/api/v1/billing/webhook')
      .set('content-type', 'application/json')
      .send('{}');

    expect(unsigned.status).toBe(400);
    expect(unsigned.body).toMatchObject({ code: 'MISSING_WEBHOOK_SIGNATURE' });

    const forged = await request(application.express)
      .post('/api/v1/billing/webhook')
      .set('content-type', 'application/json')
      .set('stripe-signature', `t=${Math.floor(Date.now() / 1_000)},v1=${'0'.repeat(64)}`)
      .send('{}');

    expect(forged.status).toBe(400);
    expect(forged.body).toMatchObject({ code: 'INVALID_WEBHOOK_SIGNATURE' });
    expect(database.queries).toEqual([]);

    const payload = JSON.stringify({
      id: 'evt_ignored_1',
      object: 'event',
      type: 'customer.updated',
      data: { object: { id: 'cus_1', object: 'customer' } },
    });
    const header = signStripe(payload, STRIPE_WEBHOOK_SECRET);

    const first = await request(application.express)
      .post('/api/v1/billing/webhook')
      .set('content-type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(first.status).toBe(200);
    expect(first.body).toEqual({ received: true, status: 'ignored' });
    // The raw body captured by express.json must be byte-for-byte what Stripe
    // signed; otherwise the HMAC check above could not have passed.
    expect(touchedSchemas(database)).toEqual(['billing']);

    const duplicate = await request(application.express)
      .post('/api/v1/billing/webhook')
      .set('content-type', 'application/json')
      .set('stripe-signature', header)
      .send(payload);

    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toEqual({ received: true, status: 'duplicate' });

    expect(
      database.queries.filter((query) =>
        /INSERT\s+INTO\s+billing\.webhook_events/i.test(query.sql),
      ),
    ).toHaveLength(2);
    expect(
      database.queries.filter(
        (query) =>
          /UPDATE\s+billing\.webhook_events/i.test(query.sql) &&
          /status\s*=\s*'ignored'/i.test(query.sql),
      ),
    ).toHaveLength(1);
  });

  it('refuses Stripe webhooks when the provider is unconfigured', async () => {
    const { application, database } = buildApplication();
    await application.start();

    const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'customer.updated' });
    const response = await request(application.express)
      .post('/api/v1/billing/webhook')
      .set('content-type', 'application/json')
      .set('stripe-signature', `t=${Math.floor(Date.now() / 1_000)},v1=${'a'.repeat(64)}`)
      .send(payload);

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: 'BILLING_NOT_CONFIGURED' });
    expect(database.queries).toEqual([]);
  });

  it('fails closed for Facebook webhooks when verification is unconfigured or unsigned', async () => {
    const unconfigured = buildApplication();
    await unconfigured.application.start();

    const missingSecret = await request(unconfigured.application.express)
      .post('/api/v1/discovery/webhook/facebook')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signFacebook('{"object":"page","entry":[]}', APP_SECRET))
      .send('{"object":"page","entry":[]}');

    expect(missingSecret.status).toBe(503);
    expect(missingSecret.body).toMatchObject({ code: 'FACEBOOK_WEBHOOK_NOT_CONFIGURED' });
    expect(unconfigured.database.queries).toEqual([]);

    const configured = buildApplication({
      facebook: { appSecret: APP_SECRET, webhookVerifyToken: 'verify-token' },
    });
    await configured.application.start();

    const unsigned = await request(configured.application.express)
      .post('/api/v1/discovery/webhook/facebook')
      .set('content-type', 'application/json')
      .send('{"object":"page","entry":[]}');

    expect(unsigned.status).toBe(400);
    expect(unsigned.body).toMatchObject({ code: 'MISSING_WEBHOOK_SIGNATURE' });

    const empty = '{"object":"page","entry":[]}';
    const signed = await request(configured.application.express)
      .post('/api/v1/discovery/webhook/facebook')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signFacebook(empty, APP_SECRET))
      .send(empty);

    expect(signed.status).toBe(200);
    expect(signed.body).toMatchObject({ acknowledged: true, status: 'ignored', received: 0 });
  });

  it('exposes the Facebook vault posture and fails closed when the key is missing', async () => {
    const { application, database } = buildApplication({
      tenants: [tenantRow(ACTIVE_TENANT_ID, 'active')],
      adAccounts: [adAccountRow()],
      facebook: { appSecret: APP_SECRET, webhookVerifyToken: 'verify-token' },
    });
    await application.start();

    const ready = await request(application.express).get('/health/ready');
    expect(ready.body.checks.modules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'discovery',
          status: 'up',
          details: expect.objectContaining({
            webhookConfigured: true,
            vaultConfigured: false,
          }),
        }),
      ]),
    );

    const payload = JSON.stringify({
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1_767_000_000,
          changes: [
            {
              field: 'leadgen',
              value: {
                leadgen_id: 'leadgen-vault-1',
                page_id: PAGE_ID,
                form_id: 'form-1',
                created_time: 1_767_000_000,
              },
            },
          ],
        },
      ],
    });

    const response = await request(application.express)
      .post('/api/v1/discovery/webhook/facebook')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signFacebook(payload, APP_SECRET))
      .send(payload);

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: 'DISCOVERY_VAULT_NOT_CONFIGURED' });
    // The credential never reaches the provider and the lead is neither stored
    // nor handed to the outbox, so a retry after key rotation is safe.
    expect(
      database.queries.some((query) => /INSERT\s+INTO\s+discovery\.leads/i.test(query.sql)),
    ).toBe(false);
    expect(
      database.queries.some((query) => /INSERT\s+INTO\s+shared\.outbox_events/i.test(query.sql)),
    ).toBe(false);
  });

  it('exposes tenant verification on the tenant API and keeps billing on the facade', async () => {
    const { application, database } = buildApplication({
      tenants: [tenantRow(ACTIVE_TENANT_ID, 'active')],
    });
    await application.start();

    const verification = await request(application.express).get(
      `/api/v1/tenants/${ACTIVE_TENANT_ID}/verification`,
    );

    expect(verification.status).toBe(200);
    expect(verification.body).toMatchObject({
      tenantId: ACTIVE_TENANT_ID,
      status: 'verified',
      tenantStatus: 'active',
    });

    database.clear();

    const billing = await request(application.express).get(
      `/api/v1/billing/tenants/${SECOND_UNKNOWN_TENANT_ID}/entitlement`,
    );
    // The facade answers only for the caller's own tenant; another tenant id is
    // refused at the edge rather than answered.
    expect(billing.status).toBe(403);
    expect(billing.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
    expect(touchedSchemas(database)).toEqual([]);
  });
});
