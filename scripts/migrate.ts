import { config as loadEnvironment } from 'dotenv';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Client, type ClientConfig } from 'pg';

// Precedence: real environment variables > .env.local > .env. `override` stays
// off so a CI or platform-injected DATABASE_URL always wins over a checked-out
// local file.
loadEnvironment({ path: ['.env.local', '.env'], quiet: true });

const MIGRATIONS_DIRECTORY = resolve(process.cwd(), 'migrations');
const MIGRATION_FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;
const ADVISORY_LOCK_KEY = 'loft-acquisition-engine:migrations';

interface Migration {
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

interface AppliedMigrationRow {
  readonly version: string;
  readonly checksum: string;
  readonly applied_at: Date;
}

/**
 * Resolve the connection string for DDL.
 *
 * Migrations take a session-level advisory lock and rely on session state, so
 * they must not run through a transaction-mode pooler (Neon's `-pooler`
 * endpoint, PgBouncer). With pooling, `pg_advisory_lock` and the matching
 * unlock can land on different server sessions, which breaks mutual exclusion
 * silently. Neon documents the direct endpoint as `DATABASE_URL_UNPOOLED`, so
 * prefer it and refuse a pooled host instead of failing halfway through DDL.
 */
function resolveDatabaseUrl(): string {
  const unpooled = process.env.DATABASE_URL_UNPOOLED?.trim();
  const fallback = process.env.DATABASE_URL?.trim();
  const databaseUrl = unpooled !== undefined && unpooled !== '' ? unpooled : fallback;

  if (databaseUrl === undefined || databaseUrl === '') {
    throw new Error(
      'DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL is required to run migrations',
    );
  }

  let hostname: string;
  try {
    hostname = new URL(databaseUrl).hostname;
  } catch {
    hostname = '';
  }

  if (hostname.includes('-pooler.')) {
    throw new Error(
      `Refusing to run migrations over the pooled endpoint (${hostname}).\n` +
        'Set DATABASE_URL_UNPOOLED to the direct Neon connection string: the same ' +
        'host without the "-pooler" suffix. Pooled connections are for the ' +
        'application, direct connections are for migrations.',
    );
  }

  return databaseUrl;
}

function createClient(): Client {
  const databaseUrl = resolveDatabaseUrl();

  const config: ClientConfig = {
    connectionString: databaseUrl,
    application_name: 'loft-acquisition-engine-migrator',
    options: '-c statement_timeout=60000 -c lock_timeout=10000',
  };

  if (process.env.DATABASE_SSL === 'true') {
    config.ssl = { rejectUnauthorized: true };
  }

  return new Client(config);
}

async function loadMigrations(): Promise<readonly Migration[]> {
  const entries = await readdir(MIGRATIONS_DIRECTORY);
  const sqlFiles = entries.filter((entry) => entry.endsWith('.sql')).sort();
  const invalid = sqlFiles.filter((entry) => !MIGRATION_FILE_PATTERN.test(entry));

  if (invalid.length > 0) {
    throw new Error(
      `Invalid migration filenames (expected NNNN_snake_case.sql): ${invalid.join(', ')}`,
    );
  }

  if (sqlFiles.length === 0) {
    throw new Error(`No migrations found in ${MIGRATIONS_DIRECTORY}`);
  }

  return Promise.all(
    sqlFiles.map(async (name) => {
      const sql = await readFile(resolve(MIGRATIONS_DIRECTORY, name), 'utf8');
      return {
        name,
        sql,
        checksum: createHash('sha256').update(sql).digest('hex'),
      };
    }),
  );
}

async function ensureMigrationTable(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version text PRIMARY KEY,
      checksum text NOT NULL,
      execution_ms integer NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

function assertAppliedMigrationsAreIntact(
  migrations: readonly Migration[],
  applied: readonly AppliedMigrationRow[],
): void {
  const filesByName = new Map(migrations.map((migration) => [migration.name, migration]));
  const missingFiles = applied
    .map((migration) => migration.version)
    .filter((version) => !filesByName.has(version));

  if (missingFiles.length > 0) {
    throw new Error(
      `Applied migrations are missing from disk: ${missingFiles.join(', ')}. Restore them before migrating.`,
    );
  }

  for (const appliedMigration of applied) {
    const file = filesByName.get(appliedMigration.version);
    if (file === undefined) {
      continue;
    }
    if (file.checksum !== appliedMigration.checksum) {
      throw new Error(
        `Checksum mismatch for applied migration ${appliedMigration.version}. Never edit applied migrations.`,
      );
    }
  }
}

/**
 * A hole in the ledger (for example 0003 applied while 0002 is still pending)
 * must stop the run. Replaying an older file after a newer one has already been
 * applied either fails on a missing predecessor or silently builds the wrong
 * schema, and applied migrations are immutable so it cannot be reordered.
 */
function assertNoOutOfOrderMigrations(
  pending: readonly Migration[],
  applied: readonly AppliedMigrationRow[],
): void {
  if (pending.length === 0 || applied.length === 0) {
    return;
  }

  const earliestPending = pending[0]?.name;
  const latestApplied = applied
    .map((migration) => migration.version)
    .sort()
    .at(-1);

  if (
    earliestPending !== undefined &&
    latestApplied !== undefined &&
    earliestPending < latestApplied
  ) {
    throw new Error(
      `Migration ${earliestPending} is pending but sorts before already-applied ` +
        `${latestApplied}. Restore the missing migration or rebuild the database ` +
        'from an empty state; out-of-order replay is unsafe.',
    );
  }
}

async function status(client: Client, migrations: readonly Migration[]): Promise<void> {
  await ensureMigrationTable(client);
  const { rows: applied } = await client.query<AppliedMigrationRow>(
    'SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version',
  );
  assertAppliedMigrationsAreIntact(migrations, applied);

  const appliedVersions = new Set(applied.map((migration) => migration.version));
  for (const migration of migrations) {
    const state = appliedVersions.has(migration.name) ? 'applied' : 'pending';
    console.log(`${state.padEnd(8)} ${migration.name}`);
  }
}

async function up(client: Client, migrations: readonly Migration[]): Promise<void> {
  await client.query('SELECT pg_advisory_lock(hashtext($1))', [ADVISORY_LOCK_KEY]);

  try {
    await ensureMigrationTable(client);

    const { rows: applied } = await client.query<AppliedMigrationRow>(
      'SELECT version, checksum, applied_at FROM public.schema_migrations ORDER BY version',
    );
    assertAppliedMigrationsAreIntact(migrations, applied);

    const appliedVersions = new Set(applied.map((migration) => migration.version));
    const pending = migrations.filter((migration) => !appliedVersions.has(migration.name));
    assertNoOutOfOrderMigrations(pending, applied);

    if (pending.length === 0) {
      console.log('Database is up to date.');
      return;
    }

    for (const migration of pending) {
      const startedAt = Date.now();
      console.log(`Applying ${migration.name}...`);

      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          `INSERT INTO public.schema_migrations (version, checksum, execution_ms)
           VALUES ($1, $2, $3)`,
          [migration.name, migration.checksum, Date.now() - startedAt],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }

      console.log(`Applied ${migration.name} (${Date.now() - startedAt}ms)`);
    }

    console.log(`Applied ${pending.length} migration(s).`);
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [ADVISORY_LOCK_KEY]);
    } catch (error) {
      console.error('Failed to release migration advisory lock:', error);
    }
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'up';
  if (command !== 'up' && command !== 'status') {
    throw new Error(`Unknown command "${command}". Expected "up" or "status".`);
  }

  const migrations = await loadMigrations();
  const client = createClient();

  await client.connect();
  try {
    if (command === 'status') {
      await status(client, migrations);
    } else {
      await up(client, migrations);
    }
  } finally {
    await client.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Migration failed:', error);
  process.exitCode = 1;
});
