import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

/**
 * Per-test PostgreSQL database.
 *
 * Integration tests that exercise the real outbox, `FOR UPDATE SKIP LOCKED`
 * claiming and the module repositories need a real cluster. They run against
 * `E2E_DATABASE_URL` when set, otherwise `DATABASE_URL` (which CI provides); the
 * suite skips cleanly when neither is reachable.
 *
 * Each test gets its own database so migration assertions, seeds and receipts
 * cannot leak between tests, and the database is dropped afterwards.
 */

const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../../migrations/', import.meta.url));

export function postgresAdminUrl(): string | undefined {
  const url = process.env.E2E_DATABASE_URL ?? process.env.DATABASE_URL;
  return url === undefined || url.trim() === '' ? undefined : url;
}

export async function canUsePostgres(url: string): Promise<boolean> {
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 3_000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

interface MigrationFile {
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

async function loadMigrations(): Promise<readonly MigrationFile[]> {
  const entries = (await readdir(MIGRATIONS_DIRECTORY)).filter((entry) => entry.endsWith('.sql'));
  entries.sort();

  return Promise.all(
    entries.map(async (name) => {
      const sql = await readFile(new URL(`../../migrations/${name}`, import.meta.url), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

function withDatabase(url: string, databaseName: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

export interface TestDatabase {
  readonly name: string;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Creates a database, applies every migration through the same forward-only
 * algorithm the CLI uses (one transaction per file plus a checksum ledger), and
 * returns its URL.
 */
export async function createTestDatabase(adminUrl: string, label: string): Promise<TestDatabase> {
  const name =
    `lae_${label}_${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`.toLowerCase();
  const admin = new Client({ connectionString: adminUrl });

  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
  } finally {
    await admin.end();
  }

  const url = withDatabase(adminUrl, name);
  const database = new Client({ connectionString: url });

  await database.connect();
  try {
    await database.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version text PRIMARY KEY,
        checksum text NOT NULL,
        execution_ms integer NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    for (const migration of await loadMigrations()) {
      const startedAt = Date.now();
      await database.query('BEGIN');
      try {
        await database.query(migration.sql);
        await database.query(
          `INSERT INTO public.schema_migrations (version, checksum, execution_ms)
           VALUES ($1, $2, $3)`,
          [migration.name, migration.checksum, Date.now() - startedAt],
        );
        await database.query('COMMIT');
      } catch (error) {
        await database.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await database.end();
  }

  return {
    name,
    url,
    async close(): Promise<void> {
      const dropper = new Client({ connectionString: adminUrl });
      await dropper.connect();
      try {
        await dropper.query(
          `SELECT pg_terminate_backend(pid)
           FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [name],
        );
        await dropper.query(`DROP DATABASE IF EXISTS "${name}"`);
      } finally {
        await dropper.end();
      }
    },
  };
}
