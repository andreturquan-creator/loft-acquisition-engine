import { AppError } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import type { LeadLookup, LeadLookupResult } from '../application/lead-lookup.js';
import { isLeadStatus, type LeadStatus } from '../domain/lead.js';

interface LeadLookupRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly status: string;
  readonly property_type: string | null;
  readonly captured_at: Date | string;
}

const LEAD_LOOKUP_COLUMNS = 'id, tenant_id, status, property_type, captured_at';

function discoveryDataCorruption(field: string): AppError {
  return new AppError(`Stored discovery record has an invalid ${field}`, {
    statusCode: 500,
    code: 'DISCOVERY_DATA_CORRUPT',
    details: { field },
  });
}

function toLeadStatus(value: string): LeadStatus {
  if (!isLeadStatus(value)) {
    throw discoveryDataCorruption('status');
  }
  return value;
}

function toDate(value: unknown, field: string): Date {
  if (!(value instanceof Date) && typeof value !== 'string') {
    throw discoveryDataCorruption(field);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw discoveryDataCorruption(field);
  }
  return date;
}

/**
 * Read-only PostgreSQL adapter for the public `LeadLookup` contract.
 *
 * It is intentionally separate from `PostgresDiscoveryRepository`: lookups by
 * another context are a narrow read path, not an administrative discovery use
 * case, and keeping it isolated makes the public projection easier to audit.
 * Every statement is parameterized and tenant-scoped.
 */
export class PostgresLeadLookup implements LeadLookup {
  constructor(private readonly database: Database) {}

  async findLead(tenantId: string, leadId: string): Promise<LeadLookupResult | undefined> {
    const result = await this.database.query<LeadLookupRow>(
      `SELECT ${LEAD_LOOKUP_COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, leadId],
    );

    const row = result.rows[0];
    if (row === undefined) {
      return undefined;
    }
    if (row.tenant_id !== tenantId) {
      // The query is tenant-scoped, so a mismatch means the database (or the
      // adapter wiring) is violating the isolation contract. Fail loudly rather
      // than leak another tenant's lead into a scoring decision.
      throw discoveryDataCorruption('tenant_id');
    }

    return {
      leadId: row.id,
      tenantId: row.tenant_id,
      status: toLeadStatus(row.status),
      propertyType: row.property_type,
      capturedAt: toDate(row.captured_at, 'captured_at'),
    };
  }
}
