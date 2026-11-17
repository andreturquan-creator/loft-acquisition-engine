import { describe, expect, it } from 'vitest';
import { PostgresBillingRepository } from '../../src/modules/billing/infrastructure/postgres-billing-repository.js';
import type { LeadIngestionRecord } from '../../src/modules/discovery/application/ports/discovery-repository.js';
import { Lead } from '../../src/modules/discovery/domain/lead.js';
import { PostgresDiscoveryRepository } from '../../src/modules/discovery/infrastructure/postgres-discovery-repository.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseQueryResult,
} from '../../src/shared/ports/database.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const CAPTURED_AT = new Date('2026-01-02T10:00:00.000Z');

interface RecordedStatement {
  readonly sql: string;
  readonly params: readonly unknown[];
}

type QueryHandler = (sql: string, params: readonly unknown[]) => readonly Record<string, unknown>[];

/**
 * PostgreSQL stand-in that records every statement. It lets the module-owned
 * repositories be exercised without a live database, which is enough to pin
 * the idempotency SQL and the branch it produces.
 */
function createDatabase(handler: QueryHandler): {
  database: Database;
  statements: RecordedStatement[];
} {
  const statements: RecordedStatement[] = [];

  const executor: DatabaseExecutor = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<DatabaseQueryResult<Row>> {
      statements.push({ sql, params });
      const rows = handler(sql, params);

      return Promise.resolve({ rows: rows as unknown as Row[], rowCount: rows.length });
    },
  };

  return {
    database: {
      query: <Row extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) => executor.query<Row>(sql, params),
      transaction<Result>(work: (transaction: DatabaseExecutor) => Promise<Result>) {
        return work(executor);
      },
      ping: () => Promise.resolve(),
      close: () => Promise.resolve(),
    },
    statements,
  };
}

function createLeadRecord(): LeadIngestionRecord {
  const lead = Lead.capture({
    id: LEAD_ID,
    tenantId: TENANT_ID,
    adAccountId: null,
    source: 'facebook',
    externalLeadId: 'leadgen-100',
    contact: {
      fullName: 'Sam Taylor',
      email: 'sam@example.com',
      phone: '+447700900123',
      postcode: 'SW1A 1AA',
    },
    form: {
      formId: 'form-1',
      campaignId: 'campaign-1',
      adId: 'ad-1',
      propertyType: 'loft',
      message: 'We would like a loft conversion quote.',
    },
    rawPayload: { leadgenId: 'leadgen-100' },
    capturedAt: CAPTURED_AT,
    now: CAPTURED_AT,
  });

  return {
    lead,
    contactFingerprint: null,
    outreachApproved: false,
    outbox: {
      eventType: 'discovery.lead.captured',
      payload: {
        leadId: lead.id,
        tenantId: lead.tenantId,
        externalLeadId: lead.externalLeadId,
      },
      occurredAt: CAPTURED_AT,
    },
  };
}

function leadRow(lead: Lead): Record<string, unknown> {
  const snapshot = lead.toSnapshot();
  const intake = snapshot.intake;

  return {
    id: snapshot.id,
    tenant_id: snapshot.tenantId,
    ad_account_id: snapshot.adAccountId,
    source: snapshot.source,
    external_lead_id: snapshot.externalLeadId,
    form_id: snapshot.formId,
    campaign_id: snapshot.campaignId,
    campaign_key: intake.attribution.campaignKey,
    ad_id: snapshot.adId,
    full_name: snapshot.fullName,
    email: snapshot.email,
    phone: snapshot.phone,
    postcode: snapshot.postcode,
    property_type: snapshot.propertyType,
    loft_type: intake.loftType,
    timeline: intake.timeline,
    budget_cents: intake.budgetCents,
    bedrooms: intake.bedrooms,
    suitability: intake.suitability,
    consent_given: intake.consent.given,
    consent_at: intake.consent.at,
    consent_version: intake.consent.version,
    consent_source: intake.consent.source,
    marketing_opt_in: intake.consent.marketingOptIn,
    utm_source: intake.attribution.utmSource,
    utm_medium: intake.attribution.utmMedium,
    utm_campaign: intake.attribution.utmCampaign,
    utm_term: intake.attribution.utmTerm,
    utm_content: intake.attribution.utmContent,
    landing_page: intake.attribution.landingPage,
    referrer: intake.attribution.referrer,
    ip_hash: intake.ipHash,
    retention_expires_at: intake.retentionExpiresAt,
    redacted_at: snapshot.redactedAt,
    message: snapshot.message,
    status: snapshot.status,
    warmth: snapshot.warmth,
    raw_payload: snapshot.rawPayload,
    captured_at: snapshot.capturedAt,
    created_at: snapshot.createdAt,
    updated_at: snapshot.updatedAt,
  };
}

describe('billing webhook ledger idempotency', () => {
  it('claims a new event with the failed-only retry predicate', async () => {
    const { database, statements } = createDatabase((sql) =>
      /INSERT INTO billing\.webhook_events/i.test(sql) ? [{ stripe_event_id: 'evt_1' }] : [],
    );
    const repository = new PostgresBillingRepository(database);

    const claim = await repository.claimWebhookEvent({
      stripeEventId: 'evt_1',
      eventType: 'customer.subscription.created',
      payload: { id: 'evt_1' },
    });

    expect(claim).toBe('process');
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toContain('ON CONFLICT (stripe_event_id) DO UPDATE');
    expect(statements[0]?.sql).toContain("WHERE webhook_event.status = 'failed'");
    expect(statements[0]?.params).toEqual([
      'evt_1',
      'customer.subscription.created',
      '{"id":"evt_1"}',
    ]);
  });

  it('treats an already-processed event as a duplicate', async () => {
    const { database, statements } = createDatabase(() => []);
    const repository = new PostgresBillingRepository(database);

    const claim = await repository.claimWebhookEvent({
      stripeEventId: 'evt_1',
      eventType: 'customer.subscription.created',
      payload: { id: 'evt_1' },
    });

    expect(claim).toBe('duplicate');
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toContain('RETURNING stripe_event_id');
  });

  it('truncates a recorded failure message to the column budget', async () => {
    const { database, statements } = createDatabase(() => []);
    const repository = new PostgresBillingRepository(database);
    const message = 'x'.repeat(2_000);

    await repository.markWebhookEventFailed('evt_1', message);

    expect(statements[0]?.params).toEqual(['evt_1', 'x'.repeat(1_000)]);
  });
});

describe('discovery outbox idempotency', () => {
  it('does not write an outbox event when the lead unique index wins', async () => {
    const { database, statements } = createDatabase((sql) =>
      /INSERT INTO discovery\.leads/i.test(sql) ? [] : [{ id: 'outbox-row' }],
    );
    const repository = new PostgresDiscoveryRepository(database);

    const outcome = await repository.saveLeadWithOutbox(createLeadRecord());

    expect(outcome).toEqual({ status: 'duplicate' });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.sql).toContain(
      'ON CONFLICT (tenant_id, source, external_lead_id) DO NOTHING',
    );
    expect(statements.some((statement) => /shared\.outbox_events/i.test(statement.sql))).toBe(
      false,
    );
  });

  it('writes exactly one outbox event for the first accepted lead', async () => {
    const record = createLeadRecord();
    const { database, statements } = createDatabase((sql) =>
      /INSERT INTO discovery\.leads/i.test(sql) ? [leadRow(record.lead)] : [],
    );
    const repository = new PostgresDiscoveryRepository(database);

    const outcome = await repository.saveLeadWithOutbox(record);

    expect(outcome.status).toBe('ingested');
    if (outcome.status !== 'ingested') {
      throw new Error('Expected the first delivery to ingest the lead');
    }
    expect(outcome.lead.id).toBe(record.lead.id);

    expect(statements).toHaveLength(2);
    const outboxStatement = statements[1];
    expect(outboxStatement?.sql).toContain('INSERT INTO shared.outbox_events');
    expect(outboxStatement?.params.slice(0, 2)).toEqual([TENANT_ID, 'discovery.lead.captured']);

    const serializedPayload = outboxStatement?.params[2];
    expect(typeof serializedPayload).toBe('string');
    expect(JSON.parse(serializedPayload as string)).toEqual(record.outbox.payload);
  });
});
