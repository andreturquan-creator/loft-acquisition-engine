import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, type Application } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { InMemoryEventBus } from '../../src/infrastructure/events/in-memory-event-bus.js';
import type { Database } from '../../src/shared/ports/database.js';

const TEST_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  AUTH_MODE: 'development',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/loft_acquisition_test',
  LOG_LEVEL: 'silent',
};

function createStubDatabase(ping: () => Promise<void> = () => Promise.resolve()): Database {
  return {
    query: vi.fn(),
    transaction: vi.fn(),
    ping: vi.fn(ping),
    close: vi.fn(() => Promise.resolve()),
  };
}

function buildApplication(database: Database = createStubDatabase()): Application {
  const config = loadConfig(TEST_ENV);
  const logger = pino({ level: 'silent' });
  const eventBus = new InMemoryEventBus(logger);

  return createApp({ config, logger, database, eventBus });
}

describe('HTTP application', () => {
  let application: Application;

  beforeAll(async () => {
    application = buildApplication();
    await application.start();
  });

  afterAll(async () => {
    await application.stop();
  });

  it('serves liveness without touching the database', async () => {
    const response = await request(application.express).get('/health/live');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'ok',
      service: 'loft-acquisition-engine',
      version: '0.1.0',
    });
    expect(response.headers['x-request-id']).toBeTypeOf('string');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('serves aggregate health with service identity and module statuses', async () => {
    const response = await request(application.express).get('/health');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: 'up',
      service: 'loft-acquisition-engine',
      version: '0.1.0',
    });
    expect(response.body.uptimeSeconds).toBeTypeOf('number');
    expect(response.body.checks.database.status).toBe('up');
    expect(response.body.checks.modules).toHaveLength(6);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('reports readiness with database and module checks', async () => {
    const response = await request(application.express).get('/health/ready');

    expect(response.status).toBe(200);
    expect(response.body.status).toBe('up');
    expect(response.body.checks.database.status).toBe('up');
    expect(response.body.checks.modules).toHaveLength(6);
    expect(response.body.checks.modules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'tenant', status: 'up' }),
        expect.objectContaining({ name: 'billing', status: 'up' }),
        expect.objectContaining({ name: 'discovery', status: 'up' }),
        expect.objectContaining({ name: 'ai-engine', status: 'up' }),
        expect.objectContaining({ name: 'outreach', status: 'up' }),
        expect.objectContaining({ name: 'crm', status: 'up' }),
      ]),
    );
  });

  it('mounts every module behind the API prefix', async () => {
    const apiIndex = await request(application.express).get('/api/v1');
    expect(apiIndex.status).toBe(200);
    expect(apiIndex.body.modules).toEqual([
      'tenant',
      'billing',
      'discovery',
      'ai-engine',
      'outreach',
      'crm',
    ]);

    for (const path of ['tenants', 'billing', 'discovery', 'ai-engine', 'outreach', 'crm']) {
      const response = await request(application.express).get(`/api/v1/${path}/status`);
      expect(response.status).toBe(200);
      expect(response.body.status).toBe('loaded');
    }
  });

  it('publishes the billing plan catalogue without touching the database', async () => {
    const response = await request(application.express).get('/api/v1/billing/plans');

    expect(response.status).toBe(200);
    expect(response.body.plans).toHaveLength(3);
    expect(response.body.plans[0]).toMatchObject({
      code: 'starter',
      currency: 'gbp',
      interval: 'month',
    });
  });

  it('accepts safe request ids and replaces missing or unsafe values', async () => {
    const supplied = await request(application.express)
      .get('/api/v1')
      .set('x-request-id', 'request-12345678');

    expect(supplied.headers['x-request-id']).toBe('request-12345678');

    const generated = await request(application.express).get('/api/v1');
    expect(generated.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    const rejected = await request(application.express)
      .get('/api/v1')
      .set('x-request-id', 'bad id with spaces');

    expect(rejected.headers['x-request-id']).not.toBe('bad id with spaces');
    expect(rejected.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it('returns RFC 9457 problem details for unknown routes', async () => {
    const response = await request(application.express).get('/api/v1/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.type).toMatch(/application\/problem\+json/);
    expect(response.body).toMatchObject({
      status: 404,
      code: 'ROUTE_NOT_FOUND',
      instance: '/api/v1/does-not-exist',
    });
    expect(response.body.requestId).toBeTypeOf('string');
  });

  it('returns a safe 400 response for malformed JSON', async () => {
    const response = await request(application.express)
      .post('/api/v1')
      .set('content-type', 'application/json')
      .send('{"unterminated":');

    expect(response.status).toBe(400);
    expect(response.type).toMatch(/application\/problem\+json/);
    expect(response.body).toMatchObject({
      status: 400,
      code: 'MALFORMED_JSON',
    });
  });

  it('returns 503 when the database is unavailable', async () => {
    const database = createStubDatabase(() => Promise.reject(new Error('database offline')));
    const failingApplication = buildApplication(database);
    await failingApplication.start();

    const response = await request(failingApplication.express).get('/health/ready');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('down');
    expect(response.body.checks.database.status).toBe('down');

    await failingApplication.stop();
  });
});
