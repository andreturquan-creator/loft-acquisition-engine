import express, { type Express } from 'express';
import request from 'supertest';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createErrorHandler } from '../../src/infrastructure/http/error-handler.js';
import { withTestPrincipal } from '../helpers/test-principal.js';
import {
  createOutreachModule,
  type OutreachModuleOptions,
} from '../../src/modules/outreach/index.js';
import { createOutreachRouter } from '../../src/modules/outreach/interface/http/outreach.routes.js';
import type { OutreachService } from '../../src/modules/outreach/application/outreach-service.js';
import type {
  MessagingGateway,
  WebhookVerificationInput,
} from '../../src/modules/outreach/application/ports/messaging-gateway.js';
import type { LeadContact, LeadContactLookup } from '../../src/modules/discovery/index.js';
import type { TenantVerificationService } from '../../src/modules/tenant/index.js';
import {
  invalidWebhookSignature,
  webhookNotConfigured,
  webhookProviderUnsupported,
} from '../../src/modules/outreach/domain/errors.js';
import type {
  MessageTemplateView,
  OutboundMessageView,
  SequenceView,
} from '../../src/modules/outreach/application/views.js';
import type { ModuleContext } from '../../src/shared/index.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseQueryResult,
} from '../../src/shared/ports/database.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const TEMPLATE_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';
const SEQUENCE_ID = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-06-15T10:00:00.000Z');

const logger = pino({ level: 'silent' });

function templateView(): MessageTemplateView {
  return {
    id: TEMPLATE_ID,
    tenantId: TENANT_ID,
    code: 'loft.sms_first',
    name: 'SMS first',
    channel: 'sms',
    status: 'active',
    subject: null,
    body: 'Hi {{firstName}}',
    variables: ['firstName'],
    providerTemplateName: null,
    language: 'en',
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function messageView(overrides: Partial<OutboundMessageView> = {}): OutboundMessageView {
  return {
    id: MESSAGE_ID,
    tenantId: TENANT_ID,
    leadId: LEAD_ID,
    channel: 'sms',
    recipient: '+447700900123',
    subject: null,
    body: 'Hi Sam',
    status: 'sent',
    templateId: TEMPLATE_ID,
    sequenceId: null,
    sequenceStep: null,
    campaignId: null,
    provider: 'twilio',
    providerMessageId: 'SM123',
    attempts: 1,
    maxAttempts: 5,
    scheduledFor: NOW,
    nextAttemptAt: null,
    failureCode: null,
    failureReason: null,
    sentAt: NOW,
    deliveredAt: null,
    failedAt: null,
    repliedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function sequenceView(): SequenceView {
  return {
    id: SEQUENCE_ID,
    tenantId: TENANT_ID,
    code: 'loft.speed_to_lead',
    name: 'Speed to lead',
    status: 'active',
    dailyLimit: 100,
    sendingWindow: { startMinute: 480, endMinute: 1200, timeZone: 'Europe/London' },
    trigger: { minWarmth: 'warm', minQualification: 'nurture' },
    steps: [{ stepNumber: 1, channel: 'sms', templateId: TEMPLATE_ID, delayMinutes: 0 }],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

interface StubService extends OutreachService {
  readonly calls: {
    readonly createTemplate: ReturnType<typeof vi.fn>;
    readonly triggerFollowUp: ReturnType<typeof vi.fn>;
    readonly dispatchDue: ReturnType<typeof vi.fn>;
  };
}

function stubService(gateway: MessagingGateway): StubService {
  const calls = {
    createTemplate: vi.fn(() => Promise.resolve(templateView())),
    triggerFollowUp: vi.fn(() =>
      Promise.resolve({ message: messageView(), dispatched: true, replayed: false }),
    ),
    dispatchDue: vi.fn(() =>
      Promise.resolve({ claimed: 1, sent: 1, retried: 0, failed: 0, deferred: 0, skipped: 0 }),
    ),
  };

  const service: OutreachService = {
    createTemplate: calls.createTemplate,
    updateTemplate: () => Promise.resolve(templateView()),
    archiveTemplate: () => Promise.resolve({ ...templateView(), status: 'archived' }),
    getTemplate: () => Promise.resolve(templateView()),
    listTemplates: () => Promise.resolve([templateView()]),
    createSequence: () => Promise.resolve(sequenceView()),
    updateSequenceStatus: () => Promise.resolve(sequenceView()),
    getSequence: () => Promise.resolve(sequenceView()),
    listSequences: () => Promise.resolve([sequenceView()]),
    triggerFollowUp: calls.triggerFollowUp,
    listMessages: () => Promise.resolve([messageView()]),
    getMessage: () => Promise.resolve(messageView()),
    dispatchDue: calls.dispatchDue,
    processDeliveryWebhook: async (input: WebhookVerificationInput) => {
      await gateway.verifyWebhook(input);
      return {
        provider: input.provider,
        duplicated: false,
        processed: 1,
        ignored: 0,
        suppressed: 0,
      };
    },
  };

  return { ...service, calls };
}

function stubGateway(): MessagingGateway {
  return {
    configuredChannels: ['email'],
    send: () => Promise.reject(new Error('not used')),
    verifyWebhook(input: WebhookVerificationInput) {
      if (input.provider === 'sendgrid') {
        throw webhookNotConfigured('sendgrid');
      }
      if (input.provider === 'twilio') {
        throw invalidWebhookSignature('twilio', 'signature mismatch');
      }
      throw webhookProviderUnsupported(input.provider);
    },
    verifySubscriptionChallenge(input) {
      if (input.provider !== 'whatsapp') {
        return undefined;
      }
      return input.query['hub.verify_token'] === 'verify-me'
        ? (input.query['hub.challenge'] ?? undefined)
        : undefined;
    },
  };
}

function buildRouterApplication(
  service?: OutreachService,
  gateway: MessagingGateway = stubGateway(),
): Express {
  const app = express();
  app.use(
    express.json({
      verify: (request, _response, buffer) => {
        request.rawBody = Buffer.from(buffer);
      },
    }),
  );
  app.use(withTestPrincipal(TENANT_ID));
  app.use(
    '/outreach',
    createOutreachRouter({ service: service ?? stubService(gateway), gateway, logger }),
  );
  app.use(createErrorHandler(logger));
  return app;
}

describe('outreach HTTP adapter', () => {
  it('serves the module probe', async () => {
    const response = await request(buildRouterApplication()).get('/outreach/status');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ module: 'outreach', status: 'loaded' });
  });

  it('validates tenant ids and bodies at the edge', async () => {
    const app = buildRouterApplication();

    const badTenant = await request(app).get('/outreach/tenants/not-a-uuid/templates');
    expect(badTenant.status).toBe(400);
    expect(badTenant.body).toMatchObject({ code: 'INVALID_TENANT_ID' });

    const badBody = await request(app)
      .post(`/outreach/tenants/${TENANT_ID}/templates`)
      .send({ name: 'Missing everything else' });
    expect(badBody.status).toBe(400);
    expect(badBody.body).toMatchObject({ code: 'VALIDATION_FAILED' });

    const badChannel = await request(app).get(
      `/outreach/tenants/${TENANT_ID}/templates?channel=pigeon`,
    );
    expect(badChannel.status).toBe(400);
    expect(badChannel.body).toMatchObject({ code: 'VALIDATION_FAILED' });

    const badMessageId = await request(app).get(
      `/outreach/tenants/${TENANT_ID}/messages/not-a-uuid`,
    );
    expect(badMessageId.status).toBe(400);
    expect(badMessageId.body).toMatchObject({ code: 'INVALID_MESSAGE_ID' });
  });

  it('creates a template and serializes dates as ISO strings', async () => {
    const service = stubService(stubGateway());
    const app = buildRouterApplication(service);

    const response = await request(app).post(`/outreach/tenants/${TENANT_ID}/templates`).send({
      code: 'loft.sms_first',
      name: 'SMS first',
      channel: 'sms',
      body: 'Hi {{firstName}}',
    });

    expect(response.status).toBe(201);
    expect(response.body.template).toMatchObject({
      id: TEMPLATE_ID,
      channel: 'sms',
      createdAt: NOW.toISOString(),
    });
    expect(service.calls.createTemplate).toHaveBeenCalledWith(
      TENANT_ID,
      expect.objectContaining({ code: 'loft.sms_first', channel: 'sms' }),
    );
  });

  it('passes the Idempotency-Key header to the follow-up use case', async () => {
    const service = stubService(stubGateway());
    const app = buildRouterApplication(service);

    const response = await request(app)
      .post(`/outreach/tenants/${TENANT_ID}/leads/${LEAD_ID}/follow-ups`)
      .set('idempotency-key', 'manual:test-1')
      .send({ channel: 'sms', body: 'Hi {{firstName}}' });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ dispatched: true, replayed: false });
    expect(service.calls.triggerFollowUp).toHaveBeenCalledWith(
      TENANT_ID,
      expect.objectContaining({ leadId: LEAD_ID, idempotencyKey: 'manual:test-1' }),
    );
  });

  it('runs a tenant-scoped dispatch', async () => {
    const service = stubService(stubGateway());
    const app = buildRouterApplication(service);

    const response = await request(app)
      .post(`/outreach/tenants/${TENANT_ID}/dispatch`)
      .send({ limit: 5 });

    expect(response.status).toBe(200);
    expect(response.body.dispatch).toMatchObject({ claimed: 1, sent: 1 });
    expect(service.calls.dispatchDue).toHaveBeenCalledWith({ tenantId: TENANT_ID, limit: 5 });
  });

  it('fails closed on webhooks and accepts a valid Meta challenge', async () => {
    const app = buildRouterApplication();

    const unconfigured = await request(app)
      .post('/outreach/webhooks/sendgrid')
      .set('content-type', 'application/json')
      .send('[]');
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.body).toMatchObject({ code: 'OUTREACH_WEBHOOK_NOT_CONFIGURED' });

    const forged = await request(app)
      .post('/outreach/webhooks/twilio')
      .set('content-type', 'application/x-www-form-urlencoded')
      .send('MessageStatus=delivered');
    expect(forged.status).toBe(400);
    expect(forged.body).toMatchObject({ code: 'INVALID_WEBHOOK_SIGNATURE' });

    const unknown = await request(app)
      .post('/outreach/webhooks/carrier-pigeon')
      .set('content-type', 'application/json')
      .send('{}');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({ code: 'OUTREACH_WEBHOOK_UNSUPPORTED' });

    const challenge = await request(app).get(
      '/outreach/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345',
    );
    expect(challenge.status).toBe(200);
    expect(challenge.text).toBe('12345');

    const rejected = await request(app).get(
      '/outreach/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345',
    );
    expect(rejected.status).toBe(400);
  });
});

class RecordingDatabase implements Database {
  readonly queries: { sql: string; params: readonly unknown[] }[] = [];

  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<DatabaseQueryResult<Row>> {
    this.queries.push({ sql, params });
    return Promise.resolve({ rows: [] as Row[], rowCount: 0 });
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
}

function outreachOptions(
  database: RecordingDatabase,
  overrides: Partial<OutreachModuleOptions> = {},
): { context: ModuleContext; options: OutreachModuleOptions } {
  const tenantVerification: TenantVerificationService = {
    verify: (tenantId) =>
      Promise.resolve({ tenantId, status: 'verified', tenantStatus: 'active', checkedAt: NOW }),
  };
  const leadContacts: LeadContactLookup = {
    findLeadContact: (tenantId, leadId): Promise<LeadContact | undefined> =>
      Promise.resolve({
        leadId,
        tenantId,
        status: 'new',
        warmth: 'hot',
        fullName: 'Sam Taylor',
        email: 'sam@example.com',
        phone: '+447700900123',
        postcode: 'SW1A 1AA',
        propertyType: 'terraced',
        capturedAt: NOW,
        outreachApproved: true,
      }),
  };

  return {
    context: {
      logger,
      database,
      eventBus: {
        publish: () => Promise.resolve(),
        subscribe: () => () => undefined,
      },
    },
    options: {
      tenantVerification,
      leadContacts,
      providers: {
        enabledChannels: ['email'],
        email: {
          fromName: 'Loft Conversions',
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
        intervalMs: 60_000,
        batchSize: 10,
        leaseMs: 60_000,
        maxAttempts: 3,
        baseRetryDelayMs: 30_000,
        maxRetryDelayMs: 300_000,
      },
      senderName: 'Loft Conversions',
      quietHours: { startMinute: 480, endMinute: 1200, timeZone: 'Europe/London' },
      dailyLimit: 100,
      now: () => NOW,
      ...overrides,
    },
  };
}

describe('outreach module lifecycle', () => {
  it('constructs without I/O, starts, mounts and stops', async () => {
    const database = new RecordingDatabase();
    const { context, options } = outreachOptions(database);

    const module = createOutreachModule(context, options);
    expect(module.name).toBe('outreach');
    expect(module.mountPath).toBe('/outreach');
    expect(database.queries).toHaveLength(0);

    expect(module.health()).toMatchObject({ status: 'degraded' });

    const app = express();
    app.use(module.mountPath, module.router);
    app.use(createErrorHandler(logger));

    module.start();
    expect(module.health()).toMatchObject({
      status: 'up',
      details: expect.objectContaining({ schema: 'outreach', enabledChannels: [] }),
    });

    const status = await request(app).get('/outreach/status');
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ module: 'outreach', status: 'loaded' });

    await module.stop();
    expect(module.health()).toMatchObject({ status: 'degraded' });

    // Idempotent lifecycle hooks must not throw.
    module.start();
    await module.stop();
  });
});
