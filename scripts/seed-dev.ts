import { config as loadEnvironment } from 'dotenv';
import { Client, type ClientConfig } from 'pg';

// Precedence: real environment variables > .env.local > .env, matching
// scripts/migrate.ts so a platform-injected DATABASE_URL always wins.
loadEnvironment({ path: ['.env.local', '.env'], quiet: true });

/**
 * Seed the fixed development tenant.
 *
 * `AUTH_MODE=disabled` on the gateway and `AUTH_MODE=dev` on the dashboard both
 * synthesise the same principal (see DEVELOPMENT_TENANT_ID / DEVELOPMENT_USER_ID
 * in src/interface/http/middleware/auth.ts and DEV_* in apps/web/src/lib/auth).
 * Tenant-scoped routes resolve that tenant id before answering, so without a
 * matching `tenant.organizations` row every dashboard read returns 404 even
 * though the schema is fully migrated.
 *
 * Idempotent: re-running upserts rather than duplicating, so it is safe in a
 * `db:seed:dev` step on every `pnpm dev`.
 */
const DEV_TENANT_ID = '00000000-0000-4000-8000-000000000000';
const DEV_USER_ID = '00000000-0000-4000-8000-000000000001';

const DEV_ORGANIZATION = {
  slug: 'demo-lofts',
  name: 'Demo Loft Conversions',
} as const;

const DEV_USER = {
  email: 'alex@loftbuild.os',
  displayName: 'Alex Morgan',
} as const;

const DEV_ROLE = 'owner';

function resolveDatabaseUrl(): string {
  const unpooled = process.env.DATABASE_URL_UNPOOLED?.trim();
  const fallback = process.env.DATABASE_URL?.trim();
  const databaseUrl = unpooled !== undefined && unpooled !== '' ? unpooled : fallback;

  if (databaseUrl === undefined || databaseUrl === '') {
    throw new Error('DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL is required to seed');
  }

  return databaseUrl;
}

function createClient(): Client {
  const config: ClientConfig = {
    connectionString: resolveDatabaseUrl(),
    application_name: 'loft-acquisition-engine-dev-seed',
    options: '-c statement_timeout=30000',
  };

  if (process.env.DATABASE_SSL === 'true') {
    config.ssl = { rejectUnauthorized: true };
  }

  return new Client(config);
}

async function seed(client: Client): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(
      `INSERT INTO tenant.organizations (id, slug, name, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (id) DO UPDATE
         SET slug = EXCLUDED.slug,
             name = EXCLUDED.name,
             status = EXCLUDED.status`,
      [DEV_TENANT_ID, DEV_ORGANIZATION.slug, DEV_ORGANIZATION.name],
    );

    await client.query(
      `INSERT INTO tenant.users (id, email, display_name, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (id) DO UPDATE
         SET email = EXCLUDED.email,
             display_name = EXCLUDED.display_name,
             status = EXCLUDED.status`,
      [DEV_USER_ID, DEV_USER.email, DEV_USER.displayName],
    );

    await client.query(
      `INSERT INTO tenant.memberships (tenant_id, user_id, role)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [DEV_TENANT_ID, DEV_USER_ID, DEV_ROLE],
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }

  console.log(`Seeded development tenant ${DEV_TENANT_ID} (${DEV_ORGANIZATION.name}).`);
  console.log(`  user:       ${DEV_USER.email} (${DEV_USER_ID})`);
  console.log(`  membership: ${DEV_ROLE}`);
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('db:seed:dev must never run against production');
  }

  const client = createClient();
  await client.connect();
  try {
    await seed(client);
  } finally {
    await client.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Seed failed:', error);
  process.exitCode = 1;
});
