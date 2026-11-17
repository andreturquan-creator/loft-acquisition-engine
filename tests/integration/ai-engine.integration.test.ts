import pino from 'pino';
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

// The development principal is confined to the development tenant, so adapter
// tests authenticate as that tenant rather than an arbitrary UUID.
const TENANT_ID = '00000000-0000-4000-8000-000000000000';
const UNKNOWN_TENANT_ID = '11111111-2222-4333-8444-555555555555';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');

interface QueryRecord {
  readonly sql: string;
  readonly params: readonly unknown[];
}

type Row = Record<string, unknown>;

interface BuildOptions {
  readonly tenants?: readonly Row[];
  readonly leads?: readonly Row[];
}

function parameter(params: readonly unknown[], index: number): unknown {
  return params[index];
}

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

function average(rows: readonly Row[]): number {
  if (rows.length === 0) {
    return 0;
  }
  return rows.reduce((sum, row) => sum + Number(row.score), 0) / rows.length;
}

function countWhere(rows: readonly Row[], field: string, value: string): number {
  return rows.filter((row) => row[field] === value).length;
}

function averageWhere(rows: readonly Row[], field: string, value: string): number {
  return average(rows.filter((row) => row[field] === value));
}

function groupBuckets(rows: readonly Row[], field: string): Row[] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = String(row[field]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  return [...groups.entries()]
    .map(([key, group]) => ({
      key,
      count: group.length,
      average_score: average(group),
    }))
    .sort((left, right) => {
      const countDifference = Number(right.count) - Number(left.count);
      return countDifference !== 0
        ? countDifference
        : String(left.key).localeCompare(String(right.key));
    });
}

/**
 * Minimal in-memory stand-in for PostgreSQL that understands only the statements
 * the ai-engine and its discovery lead lookup issue. It records every query so
 * the tests can prove tenant scoping and schema isolation, and it reconstructs
 * inserted rows so the real repository mappers are exercised end to end.
 */
class RecordingDatabase implements Database {
  readonly queries: QueryRecord[] = [];
  readonly evaluations: Row[] = [];

  private readonly tenants: ReadonlyMap<string, Row>;
  private readonly leads: ReadonlyMap<string, Row>;
  private configuration: Row | undefined;

  constructor(options: BuildOptions = {}) {
    this.tenants = new Map(
      (options.tenants ?? []).map((tenant) => [String(tenant.id), tenant] as const),
    );
    this.leads = new Map(
      (options.leads ?? []).map(
        (lead) => [`${String(lead.tenant_id)}:${String(lead.id)}`, lead] as const,
      ),
    );
  }

  query<ResultRow extends Row = Row>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<DatabaseQueryResult<ResultRow>> {
    this.queries.push({ sql, params });
    const rows = this.rowsFor(sql, params);

    return Promise.resolve({
      rows: rows as unknown as ResultRow[],
      rowCount: rows.length,
    });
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

  private rowsFor(sql: string, params: readonly unknown[]): readonly Row[] {
    if (/INSERT\s+INTO\s+ai_engine\.evaluations/i.test(sql)) {
      const row: Row = {
        id: parameter(params, 0),
        tenant_id: parameter(params, 1),
        lead_id: parameter(params, 2),
        model: parameter(params, 3),
        prompt_version: parameter(params, 4),
        score: parameter(params, 5),
        qualification: parameter(params, 6),
        rationale: parameter(params, 7),
        warmth: parameter(params, 8),
        confidence: parameter(params, 9),
        property_type: parameter(params, 10),
        timeline: parameter(params, 11),
        budget_cents: parameter(params, 12),
        budget_band: parameter(params, 13),
        breakdown: JSON.parse(String(parameter(params, 14))) as unknown,
        configuration_version: parameter(params, 15),
        request_hash: parameter(params, 16),
        idempotency_key: parameter(params, 17),
        created_at: parameter(params, 18),
      };
      this.evaluations.push(row);
      return [row];
    }

    if (/UPDATE\s+ai_engine\.scoring_configurations/i.test(sql)) {
      const expectedVersion = Number(parameter(params, 9));
      if (
        this.configuration === undefined ||
        this.configuration.tenant_id !== parameter(params, 0) ||
        Number(this.configuration.version) !== expectedVersion
      ) {
        return [];
      }

      const row: Row = {
        tenant_id: parameter(params, 0),
        version: expectedVersion + 1,
        property_weight: parameter(params, 1),
        timeline_weight: parameter(params, 2),
        budget_weight: parameter(params, 3),
        hot_threshold: parameter(params, 4),
        warm_threshold: parameter(params, 5),
        cool_threshold: parameter(params, 6),
        qualified_threshold: parameter(params, 7),
        nurture_threshold: parameter(params, 8),
        updated_at: CREATED_AT,
      };
      this.configuration = row;
      return [row];
    }

    if (/INSERT\s+INTO\s+ai_engine\.scoring_configurations/i.test(sql)) {
      const row: Row = {
        tenant_id: parameter(params, 0),
        version: 1,
        property_weight: parameter(params, 1),
        timeline_weight: parameter(params, 2),
        budget_weight: parameter(params, 3),
        hot_threshold: parameter(params, 4),
        warm_threshold: parameter(params, 5),
        cool_threshold: parameter(params, 6),
        qualified_threshold: parameter(params, 7),
        nurture_threshold: parameter(params, 8),
        updated_at: CREATED_AT,
      };
      this.configuration = row;
      return [row];
    }

    if (/INSERT\s+INTO\s+shared\.outbox_events/i.test(sql)) {
      return [];
    }

    if (/FROM\s+tenant\.organizations/i.test(sql) && /id\s*=\s*\$1/i.test(sql)) {
      const tenant = this.tenants.get(String(parameter(params, 0)));
      return tenant === undefined ? [] : [tenant];
    }

    if (/FROM\s+discovery\.leads/i.test(sql)) {
      const key = `${String(parameter(params, 0))}:${String(parameter(params, 1))}`;
      const lead = this.leads.get(key);
      return lead === undefined ? [] : [lead];
    }

    if (/FROM\s+ai_engine\.scoring_configurations/i.test(sql)) {
      if (
        this.configuration !== undefined &&
        this.configuration.tenant_id === parameter(params, 0)
      ) {
        return [this.configuration];
      }
      return [];
    }

    if (/FROM\s+ai_engine\.evaluations/i.test(sql)) {
      return this.evaluationRowsFor(sql, params);
    }

    return [];
  }

  private evaluationRowsFor(sql: string, params: readonly unknown[]): readonly Row[] {
    const tenantId = parameter(params, 0);

    if (/AS\s+total_evaluations/i.test(sql)) {
      const scoped = this.scopedEvaluations(tenantId, parameter(params, 1));
      return [
        {
          total_evaluations: scoped.length,
          average_score: average(scoped),
          scored_leads: new Set(
            scoped.map((row) => row.lead_id).filter((leadId) => leadId !== null),
          ).size,
          hot_count: countWhere(scoped, 'warmth', 'hot'),
          hot_average: averageWhere(scoped, 'warmth', 'hot'),
          warm_count: countWhere(scoped, 'warmth', 'warm'),
          warm_average: averageWhere(scoped, 'warmth', 'warm'),
          cool_count: countWhere(scoped, 'warmth', 'cool'),
          cool_average: averageWhere(scoped, 'warmth', 'cool'),
          cold_count: countWhere(scoped, 'warmth', 'cold'),
          cold_average: averageWhere(scoped, 'warmth', 'cold'),
          qualified_count: countWhere(scoped, 'qualification', 'qualified'),
          qualified_average: averageWhere(scoped, 'qualification', 'qualified'),
          nurture_count: countWhere(scoped, 'qualification', 'nurture'),
          nurture_average: averageWhere(scoped, 'qualification', 'nurture'),
          disqualified_count: countWhere(scoped, 'qualification', 'disqualified'),
          disqualified_average: averageWhere(scoped, 'qualification', 'disqualified'),
        },
      ];
    }

    if (/GROUP\s+BY\s+property_type/i.test(sql)) {
      return groupBuckets(this.scopedEvaluations(tenantId, parameter(params, 1)), 'property_type');
    }
    if (/GROUP\s+BY\s+timeline/i.test(sql)) {
      return groupBuckets(this.scopedEvaluations(tenantId, parameter(params, 1)), 'timeline');
    }

    const scoped = this.scopedEvaluations(tenantId, CREATED_AT);

    if (/id\s*=\s*\$2/i.test(sql)) {
      return scoped.filter((row) => row.id === parameter(params, 1));
    }
    if (/idempotency_key\s*=\s*\$2/i.test(sql)) {
      return scoped.filter((row) => row.idempotency_key === parameter(params, 1));
    }

    return [...scoped].sort(
      (left, right) => asDate(right.created_at).getTime() - asDate(left.created_at).getTime(),
    );
  }

  private scopedEvaluations(tenantId: unknown, since: unknown): readonly Row[] {
    const sinceTime = asDate(since).getTime();
    return this.evaluations.filter(
      (row) => row.tenant_id === tenantId && asDate(row.created_at).getTime() >= sinceTime,
    );
  }
}

function tenantRow(): Row {
  return {
    id: TENANT_ID,
    slug: 'acme-lofts',
    name: 'Acme Lofts',
    status: 'active',
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  };
}

function leadRow(): Row {
  return {
    id: LEAD_ID,
    tenant_id: TENANT_ID,
    status: 'new',
    property_type: 'semi-detached',
    captured_at: CREATED_AT,
  };
}

function buildEnvironment(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    AUTH_MODE: 'development',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/loft_acquisition_test',
    LOG_LEVEL: 'silent',
    MODULES_ENABLED: 'tenant,discovery,ai-engine',
  };
}

interface Fixture {
  readonly application: Application;
  readonly database: RecordingDatabase;
}

const running: Application[] = [];

function buildApplication(options: BuildOptions = {}): Fixture {
  const database = new RecordingDatabase(options);
  const config = loadConfig(buildEnvironment());
  const logger = pino({ level: 'silent' });

  const application = createApp({
    config,
    logger,
    database,
    eventBus: new InMemoryEventBus(logger),
  });
  running.push(application);

  return { application, database };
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

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.stop();
  }
});

describe('ai-engine integration', () => {
  it('mounts the module and reports its deterministic rubric posture', async () => {
    const { application } = buildApplication({ tenants: [tenantRow()] });
    await application.start();

    const status = await request(application.express).get('/api/v1/ai-engine/status');
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ module: 'ai-engine', status: 'loaded' });

    const ready = await request(application.express).get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.checks.modules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'ai-engine',
          status: 'up',
          details: expect.objectContaining({
            schema: 'ai_engine',
            scoringEngine: 'deterministic-rubric',
            rubricVersion: 'rubric-v1',
            scoringConsumer: expect.objectContaining({
              name: 'ai-engine.lead-captured',
              consecutiveFailures: 0,
            }),
          }),
        }),
      ]),
    );
  });

  it('rejects a foreign tenant at the edge without touching ai_engine tables', async () => {
    const { application, database } = buildApplication({ tenants: [tenantRow()] });
    await application.start();

    const response = await request(application.express)
      .post(`/api/v1/ai-engine/tenants/${UNKNOWN_TENANT_ID}/evaluations`)
      .send({ propertyType: 'detached', timeline: 'immediate' });

    // Tenant identity comes from the principal, never the URL: addressing a
    // tenant that is not the caller's is refused before any use case runs, so
    // it is a 403 rather than a 404 that would leak tenant existence.
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'TENANT_SCOPE_VIOLATION' });
    expect(touchedSchemas(database)).toEqual([]);
  });

  it('scores an ad hoc assessment and writes one outbox event atomically', async () => {
    const { application, database } = buildApplication({ tenants: [tenantRow()] });
    await application.start();

    const response = await request(application.express)
      .post(`/api/v1/ai-engine/tenants/${TENANT_ID}/evaluations`)
      .send({ propertyType: 'detached', timeline: 'immediate', budgetCents: 6_000_000 });

    expect(response.status).toBe(201);
    expect(response.body.evaluation).toMatchObject({
      tenantId: TENANT_ID,
      leadId: null,
      propertyType: 'detached',
      score: 100,
      confidence: 100,
      warmth: 'hot',
      qualification: 'qualified',
    });
    expect(touchedSchemas(database)).toEqual(['ai_engine', 'shared', 'tenant']);
    expect(
      database.queries.filter((query) => /INSERT\s+INTO\s+shared\.outbox_events/i.test(query.sql)),
    ).toHaveLength(1);
  });

  it('resolves a lead through discovery and preserves tenant scope', async () => {
    const { application, database } = buildApplication({
      tenants: [tenantRow()],
      leads: [leadRow()],
    });
    await application.start();

    const response = await request(application.express)
      .post(`/api/v1/ai-engine/tenants/${TENANT_ID}/evaluations`)
      .send({ leadId: LEAD_ID, timeline: 'within_3_months', budgetCents: 4_500_000 });

    expect(response.status).toBe(201);
    expect(response.body.evaluation).toMatchObject({
      leadId: LEAD_ID,
      propertyType: 'semi_detached',
      score: 87,
    });
    expect(touchedSchemas(database)).toEqual(['ai_engine', 'discovery', 'shared', 'tenant']);
    const discoveryQueries = database.queries.filter((query) =>
      /discovery\.leads/i.test(query.sql),
    );
    expect(discoveryQueries).toHaveLength(1);
    expect(discoveryQueries[0]?.sql).toMatch(/tenant_id\s*=\s*\$1/i);
  });

  it('persists configuration changes with a versioned outbox event', async () => {
    const { application, database } = buildApplication({ tenants: [tenantRow()] });
    await application.start();

    const defaults = await request(application.express).get(
      `/api/v1/ai-engine/tenants/${TENANT_ID}/scoring-configuration`,
    );
    expect(defaults.status).toBe(200);
    expect(defaults.body.configuration).toMatchObject({ version: 0, updatedAt: null });

    database.clear();

    const updated = await request(application.express)
      .put(`/api/v1/ai-engine/tenants/${TENANT_ID}/scoring-configuration`)
      .send({
        expectedVersion: 0,
        weights: { propertyType: 50, timeline: 25, budget: 25 },
        warmthThresholds: { hot: 75, warm: 55, cool: 35 },
        qualificationThresholds: { qualified: 65, nurture: 35 },
      });

    expect(updated.status).toBe(200);
    expect(updated.body.configuration).toMatchObject({
      version: 1,
      weights: { propertyType: 50, timeline: 25, budget: 25 },
    });

    const updatedAgain = await request(application.express)
      .put(`/api/v1/ai-engine/tenants/${TENANT_ID}/scoring-configuration`)
      .send({
        expectedVersion: 1,
        weights: { propertyType: 45, timeline: 35, budget: 20 },
        warmthThresholds: { hot: 78, warm: 58, cool: 38 },
        qualificationThresholds: { qualified: 68, nurture: 38 },
      });

    expect(updatedAgain.status).toBe(200);
    expect(updatedAgain.body.configuration).toMatchObject({
      version: 2,
      weights: { propertyType: 45, timeline: 35, budget: 20 },
    });
    expect(touchedSchemas(database)).toEqual(['ai_engine', 'shared', 'tenant']);
    expect(
      database.queries.filter((query) => /INSERT\s+INTO\s+shared\.outbox_events/i.test(query.sql)),
    ).toHaveLength(2);
  });

  it('replays an idempotent request and serves analytics from stored evaluations', async () => {
    const { application, database } = buildApplication({ tenants: [tenantRow()] });
    await application.start();

    const endpoint = `/api/v1/ai-engine/tenants/${TENANT_ID}/evaluations`;
    const payload = { propertyType: 'detached', timeline: 'immediate', budgetCents: 6_000_000 };

    const first = await request(application.express)
      .post(endpoint)
      .set('idempotency-key', 'integration-score-1')
      .send(payload);
    const replay = await request(application.express)
      .post(endpoint)
      .set('idempotency-key', 'integration-score-1')
      .send(payload);

    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.evaluation.id).toBe(first.body.evaluation.id);
    expect(
      database.queries.filter((query) => /INSERT\s+INTO\s+ai_engine\.evaluations/i.test(query.sql)),
    ).toHaveLength(1);
    expect(
      database.queries.filter((query) => /INSERT\s+INTO\s+shared\.outbox_events/i.test(query.sql)),
    ).toHaveLength(1);

    const analytics = await request(application.express).get(
      `/api/v1/ai-engine/tenants/${TENANT_ID}/analytics/leads?windowDays=30`,
    );

    expect(analytics.status).toBe(200);
    expect(analytics.body.analytics).toMatchObject({
      tenantId: TENANT_ID,
      windowDays: 30,
      totalEvaluations: 1,
      averageScore: 100,
    });
    expect(analytics.body.analytics.warmth).toHaveLength(4);
    expect(analytics.body.analytics.propertyType).toHaveLength(6);
    const warmth = analytics.body.analytics.warmth as {
      key: string;
      count: number;
      percentage: number;
    }[];
    expect(warmth.find((bucket) => bucket.key === 'hot')).toMatchObject({
      count: 1,
      percentage: 100,
    });
  });
});
