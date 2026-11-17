import { AppError } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import type { LeadContact, LeadContactLookup } from '../application/lead-contact-lookup.js';
import { isLeadStatus, isLeadWarmth, type LeadStatus, type LeadWarmth } from '../domain/lead.js';

interface LeadContactRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly status: string;
  readonly warmth: string;
  readonly full_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly property_type: string | null;
  readonly captured_at: Date | string;
  readonly outreach_approved_at: Date | string | null;
}

const LEAD_CONTACT_COLUMNS = `id, tenant_id, status, warmth, full_name, email, phone,
  postcode, property_type, captured_at, outreach_approved_at`;

function discoveryDataCorruption(field: string): AppError {
  return new AppError(`Stored discovery lead has an invalid ${field}`, {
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

function toLeadWarmth(value: string): LeadWarmth {
  if (!isLeadWarmth(value)) {
    throw discoveryDataCorruption('warmth');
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
 * Read-only PostgreSQL adapter for the public `LeadContactLookup` contract.
 *
 * It is intentionally the only discovery query that returns contact details to
 * another context. Every statement is parameterized and tenant-scoped, and a
 * mismatched tenant id is treated as a data-integrity fault rather than being
 * silently filtered, so a wiring error surfaces immediately.
 */
export class PostgresLeadContactLookup implements LeadContactLookup {
  constructor(private readonly database: Database) {}

  async findLeadContact(tenantId: string, leadId: string): Promise<LeadContact | undefined> {
    const result = await this.database.query<LeadContactRow>(
      `SELECT ${LEAD_CONTACT_COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, leadId],
    );

    const row = result.rows[0];
    if (row === undefined) {
      return undefined;
    }
    if (row.tenant_id !== tenantId || row.id !== leadId) {
      throw discoveryDataCorruption('tenant_id');
    }

    return {
      leadId: row.id,
      tenantId: row.tenant_id,
      status: toLeadStatus(row.status),
      warmth: toLeadWarmth(row.warmth),
      fullName: row.full_name,
      email: row.email,
      phone: row.phone,
      postcode: row.postcode,
      propertyType: row.property_type,
      capturedAt: toDate(row.captured_at, 'captured_at'),
      outreachApproved: row.outreach_approved_at !== null,
    };
  }
}
