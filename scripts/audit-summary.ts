import { config as loadEnvironment } from 'dotenv';
import { Client } from 'pg';

// Same precedence as the migrate and seed scripts: real environment first,
// then .env.local, then .env.
loadEnvironment({ path: ['.env.local', '.env'], quiet: true });

/**
 * Operational audit report.
 *
 * Reads the append-only `shared.audit_log` and prints an action summary plus
 * the most recent entries. It is read-only and never touches business tables,
 * so it is safe to run against a production database.
 *
 * Usage: pnpm db:audit [limit]
 */
function databaseUrl(): string {
  const url = process.env.DATABASE_URL_UNPOOLED?.trim() ?? process.env.DATABASE_URL?.trim();
  if (url === undefined || url === '') {
    throw new Error('DATABASE_URL is required');
  }
  return url;
}

async function main(): Promise<void> {
  const limit = Math.max(1, Math.min(200, Number(process.argv[2] ?? 20) || 20));
  const client = new Client({
    connectionString: databaseUrl(),
    application_name: 'loft-acquisition-engine-audit-report',
  });

  await client.connect();
  try {
    const summary = await client.query<{
      action: string;
      count: number;
      last_at: Date;
    }>(
      `SELECT action, count(*)::int AS count, max(occurred_at) AS last_at
       FROM shared.audit_log
       GROUP BY action
       ORDER BY count DESC, action ASC`,
    );

    console.log('Audit actions:');
    if (summary.rows.length === 0) {
      console.log('  (no audit records yet)');
    }
    for (const row of summary.rows) {
      console.log(
        `  ${String(row.count).padStart(6)}  ${row.action.padEnd(40)} last ${row.last_at.toISOString()}`,
      );
    }

    const recent = await client.query<{
      occurred_at: Date;
      action: string;
      resource_type: string;
      resource_id: string;
      actor_user_id: string | null;
      tenant_id: string | null;
    }>(
      `SELECT occurred_at, action, resource_type, resource_id, actor_user_id, tenant_id
       FROM shared.audit_log
       ORDER BY occurred_at DESC, id DESC
       LIMIT $1`,
      [limit],
    );

    console.log(`\nMost recent ${recent.rows.length} records:`);
    for (const row of recent.rows) {
      console.log(
        `  ${row.occurred_at.toISOString()}  ${row.action}  ${row.resource_type}:${row.resource_id}  tenant=${row.tenant_id ?? '-'} actor=${row.actor_user_id ?? '-'}`,
      );
    }
  } finally {
    await client.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Audit report failed:', error);
  process.exitCode = 1;
});
