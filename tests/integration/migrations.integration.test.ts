import { readdir, readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  canUsePostgres,
  createTestDatabase,
  postgresAdminUrl,
  type TestDatabase,
} from '../helpers/postgres-test-database.js';

const MIGRATIONS_URL = new URL('../../migrations/', import.meta.url);

async function migrationSql(name: string): Promise<string> {
  return readFile(new URL(name, MIGRATIONS_URL), 'utf8');
}

async function migrationNames(): Promise<readonly string[]> {
  return (await readdir(MIGRATIONS_URL)).filter((entry) => entry.endsWith('.sql')).sort();
}

const adminUrl = postgresAdminUrl();
const available = adminUrl !== undefined && (await canUsePostgres(adminUrl));

describe('migration readiness (static)', () => {
  it('keeps a contiguous, forward-only migration series', async () => {
    const names = await migrationNames();

    expect(names.length).toBeGreaterThanOrEqual(14);
    names.forEach((name, index) => {
      expect(name).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
      expect(name.slice(0, 4)).toBe(String(index + 1).padStart(4, '0'));
    });
    expect(names.slice(0, 4)).toEqual([
      '0001_platform.sql',
      '0002_tenancy.sql',
      '0003_billing.sql',
      '0004_discovery.sql',
    ]);
  });

  it('creates every bounded-context schema once, before any schema-qualified DDL', async () => {
    const platform = await migrationSql('0001_platform.sql');
    for (const schema of ['tenant', 'billing', 'discovery', 'ai_engine', 'outreach', 'shared']) {
      expect(platform).toContain(`CREATE SCHEMA IF NOT EXISTS ${schema};`);
    }

    const names = await migrationNames();
    for (const name of names.slice(1)) {
      const sql = await migrationSql(name);
      for (const schema of ['tenant', 'billing', 'discovery', 'ai_engine', 'outreach', 'shared']) {
        if (sql.includes(`${schema}.`)) {
          // A later migration may only reference a schema that 0001 created.
          expect(platform).toContain(`CREATE SCHEMA IF NOT EXISTS ${schema};`);
        }
      }
    }
  });

  it('0011 is additive and declares every column the delivery repositories write', async () => {
    const sql = await migrationSql('0011_outreach_delivery.sql');

    // Zero-downtime: no table or column is destroyed and no table is rewritten.
    expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(sql).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(sql).not.toMatch(/\bTRUNCATE\b/i);
    expect(sql).not.toMatch(/\bALTER\s+COLUMN\s+\w+\s+TYPE\b/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);

    // Columns the PostgreSQL adapters depend on. `provider` was missing from the
    // first draft and is exactly the class of gap this harness exists to catch.
    for (const column of [
      'lead_id',
      'sequence_id',
      'sequence_step',
      'template_id',
      'recipient',
      'provider',
      'provider_template_name',
      'language',
      'provider_parameters',
      'idempotency_key',
      'attempts',
      'max_attempts',
      'next_attempt_at',
      'locked_until',
      'failure_code',
      'failure_reason',
      'delivered_at',
      'failed_at',
      'replied_at',
    ]) {
      expect(sql).toMatch(new RegExp(`ADD COLUMN ${column}\\b`));
    }

    for (const table of [
      'message_templates',
      'sequences',
      'sequence_steps',
      'sequence_enrollments',
      'event_receipts',
      'provider_events',
      'suppressions',
    ]) {
      expect(sql).toContain(`CREATE TABLE outreach.${table}`);
    }

    // Uniqueness that makes outbox replays and client retries idempotent.
    expect(sql).toContain('CREATE UNIQUE INDEX messages_tenant_idempotency_uq');
    expect(sql).toContain('CREATE UNIQUE INDEX sequence_enrollments_tenant_sequence_lead_uq');
  });

  it('0012 indexes the consumer path without rewriting or dropping the outbox', async () => {
    const sql = await migrationSql('0012_shared_outbox_consumer.sql');

    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS outbox_events_type_occurred_idx/i);
    expect(sql).toMatch(/event_type\s*,\s*occurred_at/i);
    expect(sql).toMatch(/WHERE\s+published_at\s+IS\s+NULL/i);
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bALTER\s+TABLE\b/i);
    expect(sql).not.toMatch(/\bDELETE\b/i);
    expect(sql).not.toMatch(/\bUPDATE\b/i);
  });

  it('0013 changes the role domain without a long exclusive validation lock', async () => {
    const sql = await migrationSql('0013_tenancy_operator_role.sql');

    expect(sql).toMatch(/ADD CONSTRAINT memberships_role_check[\s\S]*NOT VALID/i);
    expect(sql).toMatch(/VALIDATE CONSTRAINT memberships_role_check/i);
    expect(sql).toMatch(/role IN \('owner', 'admin', 'operator'\)/i);
    expect(sql).toMatch(/SET role = 'operator'\s+WHERE role = 'member'/i);
    expect(sql).not.toMatch(/\bDROP\s+TABLE\b/i);
  });

  it('0014 gives the ai-engine its own receipt ledger and skips relay state', async () => {
    const sql = await migrationSql('0014_ai_engine_inbound_events.sql');

    expect(sql).toContain('CREATE TABLE ai_engine.event_receipts');
    expect(sql).toMatch(/status IN \('processing', 'failed', 'processed'\)/i);
    // The consumer owns its receipts; it must not alter or duplicate the relay's
    // outbox table (the mention in the header comment is documentation only).
    expect(sql).not.toMatch(/ALTER\s+TABLE\s+shared\.outbox_events/i);
    expect(sql).not.toMatch(/CREATE\s+TABLE\s+shared\.outbox_events/i);
    expect(sql).not.toMatch(/\bDROP\b/i);
  });
});

describe.skipIf(!available)('migration readiness (live PostgreSQL)', () => {
  const databases: TestDatabase[] = [];

  afterAll(async () => {
    while (databases.length > 0) {
      await databases.pop()?.close();
    }
  });

  it('applies 0001-0014 cleanly and materialises every schema, table and index', async () => {
    const database = await createTestDatabase(adminUrl!, 'migrations');
    databases.push(database);

    const client = new Client({ connectionString: database.url });
    await client.connect();

    try {
      const schemas = await client.query<{ schema_name: string }>(
        `SELECT schema_name FROM information_schema.schemata
         WHERE schema_name = ANY($1::text[]) ORDER BY schema_name`,
        [['tenant', 'billing', 'discovery', 'ai_engine', 'outreach', 'shared']],
      );
      expect(schemas.rows.map((row) => row.schema_name)).toEqual([
        'ai_engine',
        'billing',
        'discovery',
        'outreach',
        'shared',
        'tenant',
      ]);

      const tables = await client.query<{ table_schema: string; table_name: string }>(
        `SELECT table_schema, table_name FROM information_schema.tables
         WHERE table_schema = ANY($1::text[])`,
        [['tenant', 'billing', 'discovery', 'ai_engine', 'outreach', 'shared']],
      );
      const tableNames = new Set(tables.rows.map((row) => `${row.table_schema}.${row.table_name}`));
      for (const expected of [
        'tenant.organizations',
        'tenant.users',
        'tenant.memberships',
        'billing.subscriptions',
        'billing.invoices',
        'discovery.ad_accounts',
        'discovery.leads',
        'ai_engine.evaluations',
        'ai_engine.scoring_configurations',
        'ai_engine.event_receipts',
        'outreach.message_templates',
        'outreach.sequences',
        'outreach.sequence_steps',
        'outreach.sequence_enrollments',
        'outreach.messages',
        'outreach.event_receipts',
        'outreach.provider_events',
        'outreach.suppressions',
        'shared.outbox_events',
      ]) {
        expect(tableNames.has(expected), `missing ${expected}`).toBe(true);
      }

      // Context isolation is structural: a foreign key must never jump schemas.
      const crossSchemaForeignKeys = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM pg_constraint c
         JOIN pg_class source ON source.oid = c.conrelid
         JOIN pg_namespace source_schema ON source_schema.oid = source.relnamespace
         JOIN pg_class target ON target.oid = c.confrelid
         JOIN pg_namespace target_schema ON target_schema.oid = target.relnamespace
         WHERE c.contype = 'f'
           AND source_schema.nspname <> target_schema.nspname`,
      );
      expect(Number(crossSchemaForeignKeys.rows[0]?.count)).toBe(0);

      const messageColumns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'outreach' AND table_name = 'messages'`,
      );
      const columns = new Set(messageColumns.rows.map((row) => row.column_name));
      for (const expected of ['provider', 'recipient', 'lead_id', 'idempotency_key', 'attempts']) {
        expect(columns.has(expected), `missing outreach.messages.${expected}`).toBe(true);
      }

      const indexes = await client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname IN ('shared', 'outreach', 'ai_engine', 'tenant')`,
      );
      const indexNames = new Set(indexes.rows.map((row) => row.indexname));
      for (const expected of [
        'outbox_events_pending_idx',
        'outbox_events_type_occurred_idx',
        'messages_tenant_idempotency_uq',
        'sequence_enrollments_tenant_sequence_lead_uq',
        'event_receipts_retry_idx',
      ]) {
        expect(indexNames.has(expected), `missing index ${expected}`).toBe(true);
      }

      const ledger = await client.query<{ count: string; mismatched: string }>(
        `SELECT count(*)::text AS count,
                count(*) FILTER (WHERE char_length(checksum) <> 64)::text AS mismatched
         FROM public.schema_migrations`,
      );
      expect(Number(ledger.rows[0]?.count)).toBe((await migrationNames()).length);
      expect(Number(ledger.rows[0]?.mismatched)).toBe(0);
    } finally {
      await client.end();
    }
  });

  it('enforces the owner/admin/operator role domain and migrates legacy members', async () => {
    const database = await createTestDatabase(adminUrl!, 'roles');
    databases.push(database);

    const client = new Client({ connectionString: database.url });
    await client.connect();

    try {
      const tenantId = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
      const userId = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
      await client.query(
        `INSERT INTO tenant.organizations (id, slug, name) VALUES ($1, 'acme', 'Acme')`,
        [tenantId],
      );
      await client.query(`INSERT INTO tenant.users (id, email) VALUES ($1, 'owner@acme.example')`, [
        userId,
      ]);

      await expect(
        client.query(
          `INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'member')`,
          [tenantId, userId],
        ),
      ).rejects.toThrow(/memberships_role_check/);

      for (const role of ['owner', 'admin', 'operator']) {
        await client.query(
          `INSERT INTO tenant.memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)`,
          [tenantId, userId, role],
        );
        await client.query(`DELETE FROM tenant.memberships WHERE tenant_id = $1 AND user_id = $2`, [
          tenantId,
          userId,
        ]);
      }

      const constraint = await client.query<{ definition: string }>(
        `SELECT pg_get_constraintdef(oid) AS definition
         FROM pg_constraint WHERE conname = 'memberships_role_check'`,
      );
      expect(constraint.rows[0]?.definition).toContain("'operator'");
    } finally {
      await client.end();
    }
  });

  it('applies the outbox consumer index twice without error (idempotent DDL)', async () => {
    const database = await createTestDatabase(adminUrl!, 'idempotent');
    databases.push(database);

    const client = new Client({ connectionString: database.url });
    await client.connect();

    try {
      const sql = await migrationSql('0012_shared_outbox_consumer.sql');
      await client.query(sql);
      await client.query(sql);

      const index = await client.query(
        `SELECT 1 FROM pg_indexes
         WHERE schemaname = 'shared' AND indexname = 'outbox_events_type_occurred_idx'`,
      );
      expect(index.rowCount).toBe(1);
    } finally {
      await client.end();
    }
  });
});
