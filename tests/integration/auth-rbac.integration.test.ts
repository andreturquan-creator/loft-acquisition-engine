import { createHmac } from 'node:crypto';
import pino from 'pino';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type Application } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { InMemoryEventBus } from '../../src/infrastructure/events/in-memory-event-bus.js';
import { PostgresDatabase } from '../../src/infrastructure/database/postgres-database.js';
import { createAuthorizationGuards } from '../../src/interface/http/middleware/rbac.js';
import { createAiEngineModule } from '../../src/modules/ai-engine/index.js';
import { createBillingModule } from '../../src/modules/billing/index.js';
import { createDiscoveryModule } from '../../src/modules/discovery/index.js';
import { createOutreachModule } from '../../src/modules/outreach/index.js';
import { createTenantModule } from '../../src/modules/tenant/index.js';
import type { ModuleContext, Role } from '../../src/shared/index.js';
import { FakeMessagingGateway } from '../helpers/outreach-fakes.js';
import {
  canUsePostgres,
  createTestDatabase,
  postgresAdminUrl,
  type TestDatabase,
} from '../helpers/postgres-test-database.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const OTHER_TENANT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const OPERATOR_ID = '33333333-3333-4333-8333-333333333333';
const OUTSIDER_ID = '44444444-4444-4444-8444-444444444444';
const DISABLED_ID = '55555555-5555-4555-8555-555555555555';
const SECRET = 'auth-integration-secret-with-at-least-32-chars';

const adminUrl = postgresAdminUrl();
const available = adminUrl !== undefined && (await canUsePostgres(adminUrl));

interface AuthFixture {
  readonly app: Application;
  readonly database: PostgresDatabase;
  readonly testDatabase: TestDatabase;
}

const running: AuthFixture[] = [];

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function signToken(input: {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: Role;
  readonly expiresAt?: number;
}): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1_000);
  const payload = base64Url(
    JSON.stringify({
      sub: input.userId,
      tenant_id: input.tenantId,
      role: input.role,
      iat: now - 5,
      exp: input.expiresAt ?? now + 3_600,
    }),
  );
  const signature = createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function bearer(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

async function buildAuthFixture(): Promise<AuthFixture> {
  const testDatabase = await createTestDatabase(adminUrl!, 'auth');
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabase.url,
    DATABASE_SSL: 'false',
    LOG_LEVEL: 'silent',
    MODULES_ENABLED: 'tenant,billing,discovery,ai-engine,outreach',
    AUTH_MODE: 'hmac',
    AUTH_HMAC_SECRET: SECRET,
    AUTH_REQUIRE_MEMBERSHIP: 'true',
    FACEBOOK_APP_ID: 'app-id',
    FACEBOOK_APP_SECRET: 'facebook-app-secret',
    FACEBOOK_WEBHOOK_VERIFY_TOKEN: 'verify-token',
    FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString('base64'),
    OUTREACH_CHANNELS: 'email',
    OUTREACH_EMAIL_FROM_ADDRESS: 'hello@lofts.example.com',
  });

  const logger = pino({ level: 'silent' });
  const database = new PostgresDatabase(config.database, logger);
  const eventBus = new InMemoryEventBus(logger);
  const context: ModuleContext = {
    logger,
    database,
    eventBus,
    guards: createAuthorizationGuards(),
  };

  const tenant = createTenantModule(context);
  const billing = createBillingModule(context, { tenantVerification: tenant, stripe: {} });
  const discovery = createDiscoveryModule(context, {
    tenantVerification: tenant,
    facebook: config.integrations.facebook,
  });
  const ai = createAiEngineModule(context, {
    tenantVerification: tenant,
    leadLookup: discovery,
    scoringConsumer: {
      intervalMs: 3_600_000,
      batchSize: 10,
      maxAttempts: 3,
      baseRetryDelayMs: 1_000,
      maxRetryDelayMs: 60_000,
      autoStart: false,
    },
  });
  const gateway = new FakeMessagingGateway();
  gateway.configuredChannels = ['email'];
  const outreach = createOutreachModule(context, {
    tenantVerification: tenant,
    leadContacts: discovery,
    providers: {
      enabledChannels: ['email'],
      email: {
        fromName: 'Loft Conversions',
        fromAddress: 'hello@lofts.example.com',
        baseUrl: 'https://api.sendgrid.com',
        timeoutMs: 15_000,
      },
      sms: { baseUrl: 'https://api.twilio.com', timeoutMs: 15_000 },
      whatsapp: {
        baseUrl: 'https://graph.facebook.com',
        apiVersion: 'v21.0',
        timeoutMs: 15_000,
      },
    },
    dispatch: {
      intervalMs: 3_600_000,
      batchSize: 10,
      leaseMs: 60_000,
      maxAttempts: 3,
      baseRetryDelayMs: 1_000,
      maxRetryDelayMs: 60_000,
    },
    senderName: 'Acme Lofts',
    quietHours: { startMinute: 0, endMinute: 1439, timeZone: 'Europe/London' },
    dailyLimit: 100,
    messagingGateway: gateway,
    autoStart: false,
  });

  const app = createApp({
    config,
    logger,
    database,
    eventBus,
    modules: [tenant, billing, discovery, ai, outreach],
  });

  await app.start();
  await seedAuthData(database);

  const fixture = { app, database, testDatabase };
  running.push(fixture);
  return fixture;
}

async function seedAuthData(database: PostgresDatabase): Promise<void> {
  for (const tenantId of [TENANT_ID, OTHER_TENANT_ID]) {
    await database.query(
      `INSERT INTO tenant.organizations (id, slug, name, status)
       VALUES ($1, $2, $3, 'active')`,
      [tenantId, `tenant-${tenantId.slice(0, 6)}`, 'Acme Lofts'],
    );
  }

  const users: readonly { id: string; email: string; status: 'active' | 'disabled' }[] = [
    { id: OWNER_ID, email: 'owner@acme.example', status: 'active' },
    { id: ADMIN_ID, email: 'admin@acme.example', status: 'active' },
    { id: OPERATOR_ID, email: 'operator@acme.example', status: 'active' },
    { id: OUTSIDER_ID, email: 'outsider@acme.example', status: 'active' },
    { id: DISABLED_ID, email: 'disabled@acme.example', status: 'disabled' },
  ];

  for (const user of users) {
    await database.query(
      `INSERT INTO tenant.users (id, email, display_name, status) VALUES ($1, $2, $3, $4)`,
      [user.id, user.email, user.email.split('@')[0], user.status],
    );
  }

  const memberships: readonly { userId: string; role: Role; tenantId?: string }[] = [
    { userId: OWNER_ID, role: 'owner' },
    { userId: ADMIN_ID, role: 'admin' },
    { userId: OPERATOR_ID, role: 'operator' },
    { userId: DISABLED_ID, role: 'operator' },
    { userId: OWNER_ID, role: 'owner', tenantId: OTHER_TENANT_ID },
  ];

  for (const membership of memberships) {
    await database.query(
      `INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)`,
      [membership.tenantId ?? TENANT_ID, membership.userId, membership.role],
    );
  }
}

afterEach(async () => {
  while (running.length > 0) {
    const fixture = running.pop();
    if (fixture === undefined) {
      continue;
    }
    await fixture.app.stop();
    await fixture.database.close();
    await fixture.testDatabase.close();
  }
});

describe.skipIf(!available)('API gateway authentication and RBAC', () => {
  it('rejects missing, forged and expired tokens but keeps public surfaces open', async () => {
    const { app } = await buildAuthFixture();

    const missing = await request(app.express).get(
      `/api/v1/outreach/tenants/${TENANT_ID}/templates`,
    );
    expect(missing.status).toBe(401);
    expect(missing.body).toMatchObject({ code: 'UNAUTHORIZED' });
    expect(missing.headers['www-authenticate']).toContain('Bearer');

    const forgedToken = `${signToken({ userId: OWNER_ID, tenantId: TENANT_ID, role: 'owner' }).slice(0, -4)}AAAA`;
    const forged = await request(app.express)
      .get(`/api/v1/outreach/tenants/${TENANT_ID}/templates`)
      .set(bearer(forgedToken));
    expect(forged.status).toBe(401);
    expect(forged.body).toMatchObject({ code: 'INVALID_TOKEN' });

    const expired = await request(app.express)
      .get(`/api/v1/outreach/tenants/${TENANT_ID}/templates`)
      .set(
        bearer(
          signToken({
            userId: OWNER_ID,
            tenantId: TENANT_ID,
            role: 'owner',
            expiresAt: Math.floor(Date.now() / 1_000) - 120,
          }),
        ),
      );
    expect(expired.status).toBe(401);
    expect(expired.body).toMatchObject({ code: 'INVALID_TOKEN' });

    // Public reads and provider webhooks stay reachable without a bearer token.
    expect((await request(app.express).get('/api/v1')).status).toBe(200);
    expect((await request(app.express).get('/api/v1/billing/status')).status).toBe(200);
    expect((await request(app.express).get('/api/v1/outreach/status')).status).toBe(200);

    const unsignedWebhook = await request(app.express)
      .post('/api/v1/billing/webhook')
      .set('content-type', 'application/json')
      .send('{}');
    expect(unsignedWebhook.status).toBe(400);
    expect(unsignedWebhook.body).toMatchObject({ code: 'MISSING_WEBHOOK_SIGNATURE' });
  });

  it('lets owners administer billing and tenant lifecycle', async () => {
    const { app } = await buildAuthFixture();
    const token = signToken({ userId: OWNER_ID, tenantId: TENANT_ID, role: 'owner' });

    const entitlement = await request(app.express)
      .get(`/api/v1/billing/tenants/${TENANT_ID}/entitlement`)
      .set(bearer(token));
    expect(entitlement.status).toBe(200);
    expect(entitlement.body).toEqual({ allowed: false, reason: 'no_subscription' });

    const renamed = await request(app.express)
      .patch(`/api/v1/tenants/${TENANT_ID}`)
      .set(bearer(token))
      .send({ name: 'Acme Lofts Ltd' });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ name: 'Acme Lofts Ltd' });

    const suspended = await request(app.express)
      .post(`/api/v1/tenants/${TENANT_ID}/suspend`)
      .set(bearer(token));
    expect(suspended.status).toBe(200);
    expect(suspended.body).toMatchObject({ status: 'suspended' });

    const closed = await request(app.express)
      .post(`/api/v1/tenants/${TENANT_ID}/close`)
      .set(bearer(token));
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ status: 'closed' });
  });

  it('lets admins run integrations but not destroy the tenant', async () => {
    const { app } = await buildAuthFixture();
    const token = signToken({ userId: ADMIN_ID, tenantId: TENANT_ID, role: 'admin' });

    const entitlement = await request(app.express)
      .get(`/api/v1/billing/tenants/${TENANT_ID}/entitlement`)
      .set(bearer(token));
    expect(entitlement.status).toBe(200);

    const configuration = await request(app.express)
      .get(`/api/v1/ai-engine/tenants/${TENANT_ID}/scoring-configuration`)
      .set(bearer(token));
    expect(configuration.status).toBe(200);

    const close = await request(app.express)
      .post(`/api/v1/tenants/${TENANT_ID}/close`)
      .set(bearer(token));
    expect(close.status).toBe(403);
    expect(close.body).toMatchObject({ code: 'INSUFFICIENT_ROLE' });
  });

  it('restricts operators to lead operations and denies billing or scoring changes', async () => {
    const { app } = await buildAuthFixture();
    const token = signToken({ userId: OPERATOR_ID, tenantId: TENANT_ID, role: 'operator' });

    const templates = await request(app.express)
      .get(`/api/v1/outreach/tenants/${TENANT_ID}/templates`)
      .set(bearer(token));
    expect(templates.status).toBe(200);
    expect(templates.body).toEqual({ templates: [] });

    const dispatch = await request(app.express)
      .post(`/api/v1/outreach/tenants/${TENANT_ID}/dispatch`)
      .set(bearer(token))
      .send({});
    expect(dispatch.status).toBe(200);
    expect(dispatch.body.dispatch).toMatchObject({ claimed: 0, sent: 0 });

    const billing = await request(app.express)
      .get(`/api/v1/billing/tenants/${TENANT_ID}/entitlement`)
      .set(bearer(token));
    expect(billing.status).toBe(403);
    expect(billing.body).toMatchObject({
      code: 'INSUFFICIENT_ROLE',
      meta: { role: 'operator' },
    });

    const scoring = await request(app.express)
      .get(`/api/v1/ai-engine/tenants/${TENANT_ID}/scoring-configuration`)
      .set(bearer(token));
    expect(scoring.status).toBe(200);

    const changeScoring = await request(app.express)
      .put(`/api/v1/ai-engine/tenants/${TENANT_ID}/scoring-configuration`)
      .set(bearer(token))
      .send({});
    expect(changeScoring.status).toBe(403);

    const close = await request(app.express)
      .post(`/api/v1/tenants/${TENANT_ID}/close`)
      .set(bearer(token));
    expect(close.status).toBe(403);
  });

  it('never lets a token widen its scope to another tenant id in the URL', async () => {
    const { app } = await buildAuthFixture();
    const token = signToken({ userId: OWNER_ID, tenantId: OTHER_TENANT_ID, role: 'owner' });

    const response = await request(app.express)
      .get(`/api/v1/outreach/tenants/${TENANT_ID}/templates`)
      .set(bearer(token));

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
  });

  it('uses the persisted membership role when the token claims a higher one', async () => {
    const { app, database } = await buildAuthFixture();

    // The token says owner, but the database demoted this user to operator.
    await database.query(
      `UPDATE tenant.memberships SET role = 'operator' WHERE tenant_id = $1 AND user_id = $2`,
      [TENANT_ID, OWNER_ID],
    );

    const token = signToken({ userId: OWNER_ID, tenantId: TENANT_ID, role: 'owner' });
    const billing = await request(app.express)
      .get(`/api/v1/billing/tenants/${TENANT_ID}/entitlement`)
      .set(bearer(token));

    expect(billing.status).toBe(403);
    expect(billing.body).toMatchObject({ code: 'INSUFFICIENT_ROLE' });
  });

  it('denies users without membership or with a disabled account', async () => {
    const { app } = await buildAuthFixture();

    const outsider = await request(app.express)
      .get(`/api/v1/outreach/tenants/${TENANT_ID}/templates`)
      .set(bearer(signToken({ userId: OUTSIDER_ID, tenantId: TENANT_ID, role: 'owner' })));
    expect(outsider.status).toBe(403);
    expect(outsider.body).toMatchObject({ code: 'TENANT_ACCESS_DENIED' });

    const disabled = await request(app.express)
      .get(`/api/v1/outreach/tenants/${TENANT_ID}/templates`)
      .set(bearer(signToken({ userId: DISABLED_ID, tenantId: TENANT_ID, role: 'operator' })));
    expect(disabled.status).toBe(403);
    expect(disabled.body).toMatchObject({ code: 'USER_INACTIVE' });
  });

  it('rejects a token whose tenant claim is not a UUID', async () => {
    const { app } = await buildAuthFixture();
    const token = signToken({ userId: OWNER_ID, tenantId: 'not-a-uuid', role: 'owner' });

    const response = await request(app.express)
      .get(`/api/v1/outreach/tenants/${TENANT_ID}/templates`)
      .set(bearer(token));

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({ code: 'INVALID_TOKEN' });
  });
});
