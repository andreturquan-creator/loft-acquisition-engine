import { createHmac } from 'node:crypto';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type Application } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { PostgresAuditLogger } from '../../src/infrastructure/audit/postgres-audit-logger.js';
import { PostgresDatabase } from '../../src/infrastructure/database/postgres-database.js';
import { InMemoryEventBus } from '../../src/infrastructure/events/in-memory-event-bus.js';
import { createAuthorizationGuards } from '../../src/interface/http/middleware/rbac.js';
import { createAiEngineModule, type AiEngineModule } from '../../src/modules/ai-engine/index.js';
import { createCrmModule } from '../../src/modules/crm/index.js';
import { createDiscoveryModule } from '../../src/modules/discovery/index.js';
import { CURRENT_CONSENT_POLICY } from '../../src/modules/discovery/domain/consent.js';
import { PostgresLeadErasure } from '../../src/infrastructure/erasure/postgres-lead-erasure.js';
import { PostgresDiscoveryRepository } from '../../src/modules/discovery/infrastructure/postgres-discovery-repository.js';
import { PostgresLeadContactLookup } from '../../src/modules/discovery/infrastructure/postgres-lead-contact-lookup.js';
import { createTenantModule } from '../../src/modules/tenant/index.js';
import type { ModuleContext, Role } from '../../src/shared/index.js';
import {
  canUsePostgres,
  createTestDatabase,
  postgresAdminUrl,
  type TestDatabase,
} from '../helpers/postgres-test-database.js';

const TENANT_A = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const TENANT_B = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const PLATFORM_ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_B = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SECRET = 'milestone-one-integration-secret-32-chars';

const adminUrl = postgresAdminUrl();
const available = adminUrl !== undefined && (await canUsePostgres(adminUrl));

interface Fixture {
  readonly app: Application;
  readonly database: PostgresDatabase;
  readonly testDatabase: TestDatabase;
  readonly ai: AiEngineModule;
}

let fixture: Fixture;

// Journey state, populated in order by the sequential tests below.
let leadId = '';
let qualificationScore = 0;
let appointmentId = '';
let quotationId = '';
let dealId = '';

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function signToken(input: {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: Role;
}): string {
  const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1_000);
  const payload = base64Url(
    JSON.stringify({
      sub: input.userId,
      tenant_id: input.tenantId,
      role: input.role,
      iat: now - 5,
      exp: now + 3_600,
    }),
  );
  const signature = createHmac('sha256', SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function auth(userId: string, tenantId: string, role: Role): { authorization: string } {
  return { authorization: `Bearer ${signToken({ userId, tenantId, role })}` };
}

const adminAuth = (): { authorization: string } => auth(PLATFORM_ADMIN, TENANT_A, 'platform_admin');
const ownerA = (): { authorization: string } => auth(OWNER_A, TENANT_A, 'owner');
const ownerB = (): { authorization: string } => auth(OWNER_B, TENANT_B, 'owner');

async function seedTenants(database: PostgresDatabase): Promise<void> {
  await database.query(
    `INSERT INTO tenant.organizations (id, slug, name) VALUES
       ($1, 'acme-lofts', 'Acme Lofts'),
       ($2, 'rival-lofts', 'Rival Lofts')`,
    [TENANT_A, TENANT_B],
  );

  await database.query(
    `INSERT INTO tenant.users (id, email, display_name) VALUES
       ($1, 'admin@platform.example', 'Platform Admin'),
       ($2, 'owner@acme.example', 'Acme Owner'),
       ($3, 'owner@rival.example', 'Rival Owner')`,
    [PLATFORM_ADMIN, OWNER_A, OWNER_B],
  );

  await database.query(
    `INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES
       ($1, $3, 'platform_admin'),
       ($1, $4, 'owner'),
       ($2, $5, 'owner')`,
    [TENANT_A, TENANT_B, PLATFORM_ADMIN, OWNER_A, OWNER_B],
  );
}

async function buildFixture(): Promise<Fixture> {
  const testDatabase = await createTestDatabase(adminUrl!, 'milestone1');
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabase.url,
    DATABASE_SSL: 'false',
    LOG_LEVEL: 'silent',
    MODULES_ENABLED: 'tenant,discovery,ai-engine,crm',
    AUTH_MODE: 'hmac',
    AUTH_HMAC_SECRET: SECRET,
    AUTH_REQUIRE_MEMBERSHIP: 'true',
    INTAKE_HASH_SALT: 'milestone-one-intake-salt',
    LEAD_RETENTION_MONTHS: '24',
  });

  const logger = pino({ level: 'silent' });
  const database = new PostgresDatabase(config.database, logger);
  const eventBus = new InMemoryEventBus(logger);
  const context: ModuleContext = {
    logger,
    database,
    eventBus,
    guards: createAuthorizationGuards(),
    audit: new PostgresAuditLogger(database, logger),
  };

  const tenant = createTenantModule(context);
  const discovery = createDiscoveryModule(context, {
    tenantVerification: tenant,
    tenantDirectory: tenant,
    facebook: {},
    intakeHashSalt: 'milestone-one-intake-salt',
    retentionMonths: 24,
    // Wired exactly as the composition root does, so erasure across contexts is
    // exercised rather than stubbed.
    erasure: new PostgresLeadErasure(database),
  });
  const ai = createAiEngineModule(context, {
    tenantVerification: tenant,
    leadLookup: discovery,
    scoringConsumer: {
      intervalMs: 3_600_000,
      batchSize: 25,
      maxAttempts: 5,
      baseRetryDelayMs: 30_000,
      maxRetryDelayMs: 3_600_000,
      autoStart: false,
    },
  });
  const crm = createCrmModule(context, {
    tenantVerification: tenant,
    leadDirectory: discovery,
    campaignPerformance: discovery,
  });

  const app = createApp({
    config,
    logger,
    database,
    eventBus,
    modules: [tenant, discovery, ai, crm],
  });

  await app.start();
  await seedTenants(database);

  return { app, database, testDatabase, ai };
}

const enquiry = {
  tenant: 'acme-lofts',
  campaignKey: 'autumn-dormers',
  formKey: 'website-hero',
  fullName: 'Sam Taylor',
  email: 'sam.taylor@example.com',
  phone: '07700 900123',
  postcode: 'SW1A 1AA',
  propertyType: 'semi_detached',
  loftType: 'dormer',
  bedrooms: 3,
  timeline: 'within_3_months',
  budgetCents: 4_500_000,
  message: 'We would like a dormer conversion and a quote.',
  consent: true,
  consentVersion: '2026-11',
  utm: { source: 'google', medium: 'cpc', campaign: 'loft-conversions' },
  landingPage: 'https://acme-lofts.example/loft-quote',
} as const;

describe.skipIf(!available)('Milestone 1 acceptance journey', () => {
  beforeAll(async () => {
    fixture = await buildFixture();
  });

  afterAll(async () => {
    if (fixture === undefined) {
      return;
    }
    await fixture.app.stop();
    await fixture.database.close();
    await fixture.testDatabase.close();
  });

  describe('client management, intake and qualification', () => {
    it('lets a platform administrator provision a client account that can sign in', async () => {
      const created = await request(fixture.app.express)
        .post('/api/v1/tenants')
        .set(adminAuth())
        .send({
          name: 'Bright Lofts',
          slug: 'bright-lofts',
          ownerEmail: 'owner@bright-lofts.example',
          ownerName: 'Bright Owner',
        });

      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        name: 'Bright Lofts',
        slug: 'bright-lofts',
        status: 'active',
        ownerEmail: 'owner@bright-lofts.example',
      });

      const newTenantId = created.body.id as string;
      const newOwnerUserId = created.body.ownerUserId as string;

      // The owner membership is what makes the gateway accept the new login.
      const ownerToken = auth(newOwnerUserId, newTenantId, 'owner');
      const workspace = await request(fixture.app.express)
        .get(`/api/v1/tenants/${newTenantId}`)
        .set(ownerToken);

      expect(workspace.status).toBe(200);
      expect(workspace.body.slug).toBe('bright-lofts');

      const list = await request(fixture.app.express).get('/api/v1/tenants').set(adminAuth());
      expect(list.status).toBe(200);
      expect(list.body.tenants).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ slug: 'acme-lofts' }),
          expect.objectContaining({ slug: 'rival-lofts' }),
          expect.objectContaining({ slug: 'bright-lofts' }),
        ]),
      );

      // A workspace owner cannot enumerate the client book or create tenants.
      expect((await request(fixture.app.express).get('/api/v1/tenants').set(ownerA())).status).toBe(
        403,
      );
      expect(
        (
          await request(fixture.app.express)
            .post('/api/v1/tenants')
            .set(ownerA())
            .send({ name: 'Sneaky', slug: 'sneaky-lofts' })
        ).status,
      ).toBe(403);
    });

    it('creates a marketing campaign and captures a consented homeowner enquiry', async () => {
      const campaign = await request(fixture.app.express)
        .post(`/api/v1/discovery/tenants/${TENANT_A}/marketing-campaigns`)
        .set(ownerA())
        .send({
          name: 'Autumn dormers',
          publicKey: 'autumn-dormers',
          channel: 'website',
          utmSource: 'google',
          utmMedium: 'cpc',
          landingPage: 'https://acme-lofts.example/loft-quote',
        });

      expect(campaign.status).toBe(201);
      expect(campaign.body).toMatchObject({
        publicKey: 'autumn-dormers',
        channel: 'website',
        status: 'active',
      });

      const first = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .set('idempotency-key', 'enq-1001')
        .send(enquiry);

      expect(first.status).toBe(201);
      expect(first.body).toMatchObject({ status: 'received', replayed: false });
      expect(first.body.leadId).toMatch(/^[0-9a-f-]{36}$/);
      leadId = first.body.leadId as string;

      // At-least-once delivery is safe: the same idempotency key resolves to
      // the original enquiry instead of creating a duplicate.
      const replay = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .set('idempotency-key', 'enq-1001')
        .send(enquiry);

      expect(replay.status).toBe(200);
      expect(replay.body).toMatchObject({ leadId, replayed: true });

      // A second submission with a fresh idempotency key but the same contact is
      // the same enquiry: no second lead, no second evaluation, no second
      // automated follow-up.
      const repeat = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .send(enquiry);
      expect(repeat.status).toBe(200);
      expect(repeat.body).toMatchObject({ leadId, duplicate: true, replayed: false });

      const leadCount = await fixture.database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM discovery.leads WHERE tenant_id = $1`,
        [TENANT_A],
      );
      expect(leadCount.rows[0]?.count).toBe('1');

      // A public form submission is not cleared for automated contact on its
      // own: outreach sees it as unapproved until a tenant member approves it.
      const contacts = new PostgresLeadContactLookup(fixture.database);
      expect((await contacts.findLeadContact(TENANT_A, leadId))?.outreachApproved).toBe(false);

      const approval = await request(fixture.app.express)
        .post(`/api/v1/discovery/tenants/${TENANT_A}/leads/${leadId}/outreach-approval`)
        .set(ownerA());
      expect(approval.status).toBe(200);
      expect((await contacts.findLeadContact(TENANT_A, leadId))?.outreachApproved).toBe(true);

      const stored = await fixture.database.query<Record<string, unknown>>(
        `SELECT tenant_id, source, campaign_key, consent_given, consent_version,
                consent_text_hash, loft_type, timeline, budget_cents, retention_expires_at,
                ip_hash, email, phone
         FROM discovery.leads
         WHERE id = $1`,
        [leadId],
      );

      expect(stored.rows).toHaveLength(1);
      expect(stored.rows[0]).toMatchObject({
        tenant_id: TENANT_A,
        source: 'website',
        campaign_key: 'autumn-dormers',
        consent_given: true,
        consent_version: '2026-11',
        loft_type: 'dormer',
        timeline: 'within_3_months',
        budget_cents: 4_500_000,
        email: 'sam.taylor@example.com',
        phone: '+447700900123',
      });
      // Consent is evidence only if the hash matches the canonical policy text.
      expect(stored.rows[0]?.consent_text_hash).toBe(CURRENT_CONSENT_POLICY.textHash);
      expect(stored.rows[0]?.retention_expires_at).not.toBeNull();
      expect(String(stored.rows[0]?.ip_hash)).toMatch(/^[0-9a-f]{64}$/);

      const outbox = await fixture.database.query<Record<string, unknown>>(
        `SELECT event_type, payload FROM shared.outbox_events
         WHERE tenant_id = $1 AND event_type = 'discovery.lead.captured'`,
        [TENANT_A],
      );
      expect(outbox.rows).toHaveLength(1);
      expect(outbox.rows[0]?.payload).toMatchObject({
        leadId,
        tenantId: TENANT_A,
        source: 'website',
        campaignKey: 'autumn-dormers',
        timeline: 'within_3_months',
        budgetCents: 4_500_000,
      });
    });

    it('grades the lead asynchronously with an explainable score', async () => {
      const run = await fixture.ai.consumeLeadCapturedOnce();
      expect(run).toMatchObject({ claimed: 1, processed: 1, failed: 0 });

      const evaluations = await fixture.database.query<Record<string, unknown>>(
        `SELECT lead_id, score, warmth, qualification, confidence, breakdown
         FROM ai_engine.evaluations
         WHERE tenant_id = $1 AND lead_id = $2`,
        [TENANT_A, leadId],
      );

      expect(evaluations.rows).toHaveLength(1);
      const evaluation = evaluations.rows[0]!;
      qualificationScore = Number(evaluation.score);
      expect(qualificationScore).toBeGreaterThan(0);
      expect(qualificationScore).toBeLessThanOrEqual(100);
      expect(Number(evaluation.confidence)).toBeGreaterThan(0);
      expect(evaluation.warmth).toMatch(/hot|warm|cool|cold/);
      expect(evaluation.qualification).toMatch(/qualified|nurture|unqualified/);

      const breakdown = evaluation.breakdown as Record<string, unknown>;
      expect(breakdown).toHaveProperty('propertyType');
      expect(breakdown).toHaveProperty('timeline');
      expect(breakdown).toHaveProperty('budget');
    });

    it('shows the scored lead on the client CRM pipeline with its attribution', async () => {
      const pipeline = await request(fixture.app.express)
        .get(`/api/v1/crm/tenants/${TENANT_A}/pipeline?limit=100`)
        .set(ownerA());

      expect(pipeline.status).toBe(200);
      const newStage = (pipeline.body.stages as { stage: string; leads: unknown[] }[]).find(
        (stage) => stage.stage === 'new',
      );
      expect(newStage).toBeDefined();

      const lead = (newStage?.leads as Record<string, unknown>[]).find(
        (candidate) => candidate.leadId === leadId,
      );

      expect(lead).toMatchObject({
        leadId,
        source: 'website',
        campaignKey: 'autumn-dormers',
        fullName: 'Sam Taylor',
        email: 'sam.taylor@example.com',
        stage: 'new',
      });
    });
  });

  describe('commercial pipeline', () => {
    it('lets the client update the lead stage and rejects an illegal move', async () => {
      const qualified = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_A}/leads/${leadId}/stage`)
        .set(ownerA())
        .send({ stage: 'qualified', note: 'Budget confirmed on the call' });

      expect(qualified.status).toBe(200);
      expect(qualified.body.stage).toBe('qualified');

      const backwards = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_A}/leads/${leadId}/stage`)
        .set(ownerA())
        .send({ stage: 'new' });

      expect(backwards.status).toBe(409);
      expect(backwards.body.code).toBe('INVALID_STAGE_TRANSITION');
    });

    it('records an appointment and advances the pipeline', async () => {
      const scheduledFor = new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000).toISOString();
      const appointment = await request(fixture.app.express)
        .post(`/api/v1/crm/tenants/${TENANT_A}/appointments`)
        .set(ownerA())
        .send({
          leadId,
          kind: 'site_survey',
          scheduledFor,
          durationMinutes: 90,
          location: '12 Elm Road, London',
          notes: 'Access via the side gate',
        });

      expect(appointment.status).toBe(201);
      expect(appointment.body).toMatchObject({
        leadId,
        kind: 'site_survey',
        status: 'scheduled',
        durationMinutes: 90,
      });
      appointmentId = appointment.body.id as string;

      const detail = await request(fixture.app.express)
        .get(`/api/v1/crm/tenants/${TENANT_A}/leads/${leadId}`)
        .set(ownerA());

      expect(detail.status).toBe(200);
      expect(detail.body.lead.stage).toBe('appointment_booked');
      expect(detail.body.appointments).toHaveLength(1);
      expect(detail.body.stageHistory).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ fromStage: 'new', toStage: 'qualified' }),
          expect.objectContaining({ fromStage: 'qualified', toStage: 'appointment_booked' }),
        ]),
      );

      const completed = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_A}/appointments/${appointmentId}`)
        .set(ownerA())
        .send({ action: 'complete' });

      expect(completed.status).toBe(200);
      expect(completed.body.status).toBe('completed');
    });

    it('associates a quotation and a deal with the lead', async () => {
      const quotation = await request(fixture.app.express)
        .post(`/api/v1/crm/tenants/${TENANT_A}/quotations`)
        .set(ownerA())
        .send({
          leadId,
          reference: 'Q-2026-0001',
          amountCents: 4_200_000,
          validUntil: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000).toISOString(),
          notes: 'Dormer with two velux windows',
        });

      expect(quotation.status).toBe(201);
      expect(quotation.body.quotation).toMatchObject({
        leadId,
        reference: 'Q-2026-0001',
        amountCents: 4_200_000,
        status: 'draft',
      });
      quotationId = quotation.body.quotation.id as string;

      const sent = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_A}/quotations/${quotationId}`)
        .set(ownerA())
        .send({ action: 'send' });
      expect(sent.status).toBe(200);
      expect(sent.body.quotation.status).toBe('sent');

      const accepted = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_A}/quotations/${quotationId}`)
        .set(ownerA())
        .send({ action: 'accept' });

      expect(accepted.status).toBe(200);
      expect(accepted.body.quotation.status).toBe('accepted');
      expect(accepted.body.deal).toMatchObject({
        leadId,
        quotationId,
        valueCents: 4_200_000,
        status: 'open',
      });
      dealId = accepted.body.deal.id as string;
    });

    it('wins the deal and reports the correct acquisition metrics', async () => {
      const won = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_A}/deals/${dealId}`)
        .set(ownerA())
        .send({ action: 'win' });

      expect(won.status).toBe(200);
      expect(won.body).toMatchObject({ status: 'won', valueCents: 4_200_000 });

      const pipeline = await request(fixture.app.express)
        .get(`/api/v1/crm/tenants/${TENANT_A}/pipeline?limit=100`)
        .set(ownerA());
      const wonStage = (pipeline.body.stages as { stage: string; leads: unknown[] }[]).find(
        (stage) => stage.stage === 'won',
      );
      expect(wonStage?.leads).toEqual(
        expect.arrayContaining([expect.objectContaining({ leadId })]),
      );

      const dashboard = await request(fixture.app.express)
        .get(`/api/v1/crm/tenants/${TENANT_A}/dashboard?windowDays=365`)
        .set(ownerA());

      expect(dashboard.status).toBe(200);
      expect(dashboard.body.totals).toMatchObject({
        leads: 1,
        qualifiedLeads: 1,
        appointments: 1,
        appointmentsCompleted: 1,
        quotations: 1,
        quotationsAccepted: 1,
        wonDeals: 1,
        wonValueCents: 4_200_000,
        averageDealValueCents: 4_200_000,
      });
      expect(dashboard.body.funnel).toEqual(
        expect.arrayContaining([expect.objectContaining({ stage: 'won', count: 1 })]),
      );
      expect(dashboard.body.quotations).toMatchObject({
        accepted: 1,
        acceptedValueCents: 4_200_000,
        // The only quotation has been accepted, so nothing is still open.
        totalValueCents: 0,
      });
      // Spend comes from an undated provider cache, so cost metrics are
      // lifetime while the period metrics above are windowed.
      expect(dashboard.body.totals.spendBasis).toBe('lifetime');
      // Conversion is cohort-consistent and therefore cannot exceed 100%.
      expect(dashboard.body.totals.conversionRate).toBeLessThanOrEqual(100);
      expect(dashboard.body.campaigns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: 'autumn-dormers',
            leads: 1,
            wonDeals: 1,
            wonValueCents: 4_200_000,
          }),
        ]),
      );
    });
  });

  describe('tenant isolation and controls', () => {
    it('never lets another tenant read or mutate this client’s data', async () => {
      // A route parameter can never widen the token's tenant scope.
      expect(
        (
          await request(fixture.app.express)
            .get(`/api/v1/crm/tenants/${TENANT_A}/pipeline`)
            .set(ownerB())
        ).status,
      ).toBe(403);
      expect(
        (
          await request(fixture.app.express)
            .get(`/api/v1/crm/tenants/${TENANT_A}/dashboard`)
            .set(ownerB())
        ).status,
      ).toBe(403);
      expect(
        (
          await request(fixture.app.express)
            .get(`/api/v1/discovery/tenants/${TENANT_A}/leads`)
            .set(ownerB())
        ).status,
      ).toBe(403);

      // With its own tenant scope, tenant B still cannot touch A's records:
      // every lookup is tenant-filtered and returns not-found.
      const stage = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_B}/leads/${leadId}/stage`)
        .set(ownerB())
        .send({ stage: 'qualified' });
      expect(stage.status).toBe(404);
      expect(stage.body.code).toBe('LEAD_NOT_FOUND');

      const appointment = await request(fixture.app.express)
        .post(`/api/v1/crm/tenants/${TENANT_B}/appointments`)
        .set(ownerB())
        .send({
          leadId,
          scheduledFor: new Date(Date.now() + 86_400_000).toISOString(),
        });
      expect(appointment.status).toBe(404);

      const deal = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_B}/deals/${dealId}`)
        .set(ownerB())
        .send({ action: 'lose' });
      expect(deal.status).toBe(404);

      // Tenant B's own board is empty, not a projection of A's data.
      const ownPipeline = await request(fixture.app.express)
        .get(`/api/v1/crm/tenants/${TENANT_B}/pipeline`)
        .set(ownerB());
      expect(ownPipeline.status).toBe(200);
      for (const stageRow of ownPipeline.body.stages as { count: number }[]) {
        expect(stageRow.count).toBe(0);
      }
    });

    it('rejects malformed, unauthenticated and non-consensual requests', async () => {
      const unauthenticated = await request(fixture.app.express).get(
        `/api/v1/crm/tenants/${TENANT_A}/pipeline`,
      );
      expect(unauthenticated.status).toBe(401);

      const noConsent = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .send({ ...enquiry, consent: false });
      expect(noConsent.status).toBe(400);

      const unknownTenant = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .send({ ...enquiry, tenant: 'does-not-exist' });
      expect(unknownTenant.status).toBe(404);
      expect(unknownTenant.body.code).toBe('TENANT_NOT_FOUND');

      const unknownCampaign = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .send({ ...enquiry, campaignKey: 'not-a-campaign' });
      expect(unknownCampaign.status).toBe(400);
      expect(unknownCampaign.body.code).toBe('UNKNOWN_CAMPAIGN');

      // A consent version the server cannot resolve to canonical text is not
      // evidence, so intake refuses it rather than recording an unverifiable
      // claim.
      const unknownConsent = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .send({ ...enquiry, consentVersion: '1999-01' });
      expect(unknownConsent.status).toBe(400);
      expect(unknownConsent.body.code).toBe('UNKNOWN_CONSENT_VERSION');

      const honeypot = await request(fixture.app.express)
        .post('/api/v1/discovery/public/leads')
        .send({ ...enquiry, website: 'https://spam.example' });
      expect(honeypot.status).toBe(400);

      const malformedLead = await request(fixture.app.express)
        .patch(`/api/v1/crm/tenants/${TENANT_A}/leads/not-a-uuid/stage`)
        .set(ownerA())
        .send({ stage: 'qualified' });
      expect(malformedLead.status).toBe(400);
      expect(malformedLead.body.code).toBe('INVALID_PATH_PARAMETER');
    });

    it('writes an append-only audit trail for the commercial milestones', async () => {
      const actions = await fixture.database.query<{ action: string }>(
        `SELECT action FROM shared.audit_log WHERE tenant_id = $1`,
        [TENANT_A],
      );
      const recorded = actions.rows.map((row) => row.action);

      expect(recorded).toEqual(
        expect.arrayContaining([
          'discovery.lead.captured',
          'crm.lead.stage_changed',
          'crm.appointment.created',
          'crm.quotation.created',
          'crm.deal.updated',
        ]),
      );

      const provisioned = await fixture.database.query<{ action: string }>(
        `SELECT action FROM shared.audit_log
         WHERE action = 'tenant.client_account.provisioned'`,
      );
      expect(provisioned.rows).toHaveLength(1);
    });

    it('honours the retention control by redacting an expired enquiry', async () => {
      await fixture.database.query(
        `UPDATE discovery.leads
         SET retention_expires_at = now() - interval '1 day'
         WHERE tenant_id = $1 AND id = $2`,
        [TENANT_A, leadId],
      );

      const purge = await request(fixture.app.express)
        .post(`/api/v1/discovery/tenants/${TENANT_A}/leads/retention/purge`)
        .set(ownerA());

      expect(purge.status).toBe(200);
      expect(purge.body.redacted).toBe(1);

      const redacted = await fixture.database.query<Record<string, unknown>>(
        `SELECT email, phone, full_name, postcode, redacted_at, status,
                ip_hash, referrer, landing_page, utm_source, contact_fingerprint
         FROM discovery.leads WHERE tenant_id = $1 AND id = $2`,
        [TENANT_A, leadId],
      );
      expect(redacted.rows[0]).toMatchObject({
        email: null,
        phone: null,
        full_name: null,
        postcode: null,
        status: 'archived',
        // Erasure is only complete when indirect identifiers go too.
        ip_hash: null,
        referrer: null,
        landing_page: null,
        utm_source: null,
        contact_fingerprint: null,
      });
      expect(redacted.rows[0]?.redacted_at).not.toBeNull();

      // The queued outbox event carries its own copy of the enquiry; redacting
      // only discovery.leads would leave the personal data waiting to be sent.
      const outboxRows = await fixture.database.query<Record<string, unknown>>(
        `SELECT payload FROM shared.outbox_events
         WHERE tenant_id = $1 AND payload->>'leadId' = $2`,
        [TENANT_A, leadId],
      );
      expect(outboxRows.rows.length).toBeGreaterThan(0);
      for (const row of outboxRows.rows) {
        const payload = row.payload as Record<string, unknown>;
        expect(payload).not.toHaveProperty('fullName');
        expect(payload).not.toHaveProperty('email');
        expect(payload).not.toHaveProperty('phone');
        expect(payload).not.toHaveProperty('postcode');
        expect(payload).not.toHaveProperty('message');
      }

      // The commercial history survives the redaction.
      const detail = await request(fixture.app.express)
        .get(`/api/v1/crm/tenants/${TENANT_A}/leads/${leadId}`)
        .set(ownerA());
      expect(detail.status).toBe(200);
      expect(detail.body.lead.fullName).toBeNull();
      expect(detail.body.deal).toMatchObject({ status: 'won', valueCents: 4_200_000 });
    });

    it('scrubs outreach copies when a lead is erased', async () => {
      // A message the outreach context rendered for this lead still holds the
      // householder's address and a personalised body.
      await fixture.database.query(
        `INSERT INTO outreach.messages (
           id, tenant_id, lead_id, channel, status, body, recipient, language,
           provider_parameters, idempotency_key, attempts, max_attempts, created_at, updated_at
         ) VALUES (gen_random_uuid(), $1, $2, 'sms', 'queued', 'Hi Sam, about your loft',
           '+447700900123', 'en', '{}', 'erasure-test-1', 0, 3, now(), now())`,
        [TENANT_A, leadId],
      );

      const erased = await request(fixture.app.express)
        .delete(`/api/v1/discovery/tenants/${TENANT_A}/leads/${leadId}`)
        .set(ownerA());
      expect(erased.status).toBe(200);

      const message = await fixture.database.query<Record<string, unknown>>(
        `SELECT recipient, body, subject FROM outreach.messages WHERE idempotency_key = 'erasure-test-1'`,
      );
      expect(message.rows[0]).toMatchObject({
        recipient: '[erased]',
        body: '[erased]',
        subject: null,
      });
    });

    it('sweeps expired leads across tenants without operator action', async () => {
      // A lead that has passed its retention date, as the hourly sweep would
      // find it.
      await fixture.database.query(
        `INSERT INTO discovery.leads (
           id, tenant_id, source, external_lead_id, full_name, email, status, warmth,
           raw_payload, captured_at, retention_expires_at, ip_hash, consent_given,
           consent_version
         ) VALUES (gen_random_uuid(), $1, 'website', 'sweep-test-1', 'Sweep Test',
           'sweep@example.com', 'new', 'warm', '{}'::jsonb, now(), now() - interval '1 day',
           repeat('a', 64), true, '2026-11')`,
        [TENANT_A],
      );

      const repository = new PostgresDiscoveryRepository(fixture.database);
      const tenants = await repository.listTenantIdsWithExpiredLeads(new Date(), 10);
      expect(tenants).toContain(TENANT_A);

      const redacted = await repository.redactExpiredLeads(TENANT_A, new Date());
      expect(redacted).toBeGreaterThanOrEqual(1);

      const swept = await fixture.database.query<Record<string, unknown>>(
        `SELECT email, full_name, ip_hash, status FROM discovery.leads
         WHERE external_lead_id = 'sweep-test-1'`,
      );
      expect(swept.rows[0]).toMatchObject({
        email: null,
        full_name: null,
        ip_hash: null,
        status: 'archived',
      });
    });
  });
});
