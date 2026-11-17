import { randomUUID } from 'node:crypto';
import { config as loadEnvironment } from 'dotenv';
import { Client, type ClientConfig } from 'pg';

/**
 * Bootstraps the first platform administrator.
 *
 * Milestone 1 shipped `platform_admin` as a role the API can check but never
 * grant: `ASSIGNABLE_MEMBER_ROLES` excludes it and the development seed creates
 * an `owner`. That left `POST /tenants` and `GET /tenants` unreachable for every
 * real user, so a client could only be provisioned with a manual SQL INSERT.
 *
 * This script is that missing bootstrap, made explicit, idempotent and audited.
 * It is the *only* supported way to create a platform administrator, and it is
 * deliberately a CLI rather than an API so it cannot be reached over HTTP.
 *
 * Usage:
 *   pnpm tenant:bootstrap-admin --email ops@example.com [--name "Ops"] [--org-slug loftbuild-platform]
 *
 * Re-running with the same email is a no-op apart from re-asserting the role.
 * It never grants `platform_admin` to an existing member of a client tenant:
 * the membership is always created in the dedicated platform organisation.
 */

loadEnvironment({ path: ['.env.local', '.env'], quiet: true });

/** Fixed identifier so repeat runs converge on one platform organisation. */
const PLATFORM_TENANT_ID = '00000000-0000-4000-8000-0000000000aa';
const DEFAULT_ORG_SLUG = 'loftbuild-platform';
const DEFAULT_ORG_NAME = 'LoftBuild.os Platform';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

interface Options {
  readonly email: string;
  readonly name: string;
  readonly orgSlug: string;
}

function parseArgs(argv: readonly string[]): Options {
  let email: string | undefined;
  let name: string | undefined;
  let orgSlug: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--email') {
      email = argv[index + 1];
      index += 1;
    } else if (arg === '--name') {
      name = argv[index + 1];
      index += 1;
    } else if (arg === '--org-slug') {
      orgSlug = argv[index + 1];
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (email === undefined || !EMAIL_PATTERN.test(email)) {
    throw new Error('--email is required and must be a valid email address');
  }

  const slug = (orgSlug ?? DEFAULT_ORG_SLUG).trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/.test(slug)) {
    throw new Error('--org-slug must be a lowercase slug of 1-63 characters');
  }

  return {
    email: email.trim().toLowerCase(),
    name: (name ?? email.split('@')[0] ?? 'Platform Admin').slice(0, 160),
    orgSlug: slug,
  };
}

function resolveDatabaseUrl(): string {
  const unpooled = process.env.DATABASE_URL_UNPOOLED?.trim();
  const fallback = process.env.DATABASE_URL?.trim();
  const url = unpooled !== undefined && unpooled !== '' ? unpooled : fallback;

  if (url === undefined || url === '') {
    throw new Error('DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL is required');
  }

  return url;
}

/** Host and database only — never the credentials. */
function describeTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname}`;
  } catch {
    return 'unknown target';
  }
}

function createClient(): Client {
  const config: ClientConfig = {
    connectionString: resolveDatabaseUrl(),
    application_name: 'loft-acquisition-engine-bootstrap-platform-admin',
    options: '-c statement_timeout=30000',
  };

  if (process.env.DATABASE_SSL === 'true') {
    config.ssl = { rejectUnauthorized: true };
  }

  return new Client(config);
}

interface BootstrapResult {
  readonly userId: string;
  readonly createdUser: boolean;
  readonly createdMembership: boolean;
}

async function bootstrap(client: Client, options: Options): Promise<BootstrapResult> {
  await client.query('BEGIN');
  try {
    await client.query(
      `INSERT INTO tenant.organizations (id, slug, name, status)
       VALUES ($1, $2, $3, 'active')
       ON CONFLICT (id) DO UPDATE
         SET name = EXCLUDED.name,
             status = 'active'`,
      [PLATFORM_TENANT_ID, options.orgSlug, DEFAULT_ORG_NAME],
    );

    const existingUser = await client.query<{ id: string }>(
      `SELECT id FROM tenant.users WHERE lower(email) = $1`,
      [options.email],
    );
    const createdUser = existingUser.rowCount === 0;
    const userId = existingUser.rows[0]?.id ?? randomUUID();

    if (createdUser) {
      await client.query(
        `INSERT INTO tenant.users (id, email, display_name, status)
         VALUES ($1, $2, $3, 'active')`,
        [userId, options.email, options.name],
      );
    }

    const existingMembership = await client.query<{ role: string }>(
      `SELECT role FROM tenant.memberships WHERE tenant_id = $1 AND user_id = $2`,
      [PLATFORM_TENANT_ID, userId],
    );
    const createdMembership = existingMembership.rowCount === 0;

    await client.query(
      `INSERT INTO tenant.memberships (tenant_id, user_id, role)
       VALUES ($1, $2, 'platform_admin')
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = 'platform_admin'`,
      [PLATFORM_TENANT_ID, userId],
    );

    // Append-only audit trail: record the bootstrap itself.
    await client.query(
      `INSERT INTO shared.audit_log (tenant_id, actor_user_id, action, resource_type, resource_id, metadata, occurred_at)
       VALUES ($1, NULL, 'tenancy.platform_admin.bootstrapped', 'membership', $2, $3::jsonb, now())`,
      [
        PLATFORM_TENANT_ID,
        userId,
        JSON.stringify({
          email: options.email,
          orgSlug: options.orgSlug,
          createdUser,
          createdMembership,
        }),
      ],
    );

    await client.query('COMMIT');
    return { userId, createdUser, createdMembership };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const target = describeTarget(resolveDatabaseUrl());

  console.log(`Bootstrapping platform administrator on ${target}`);
  console.log(`  email:     ${options.email}`);
  console.log(`  org slug:  ${options.orgSlug}`);

  const client = createClient();
  await client.connect();
  try {
    const result = await bootstrap(client, options);
    console.log(`  user:      ${result.userId} (${result.createdUser ? 'created' : 'existing'})`);
    console.log(
      `  role:      platform_admin (${result.createdMembership ? 'granted' : 're-asserted'})`,
    );
    console.log('Done. Sign in with this identity through the configured IdP.');
  } finally {
    await client.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Bootstrap failed:', error);
  process.exitCode = 1;
});
