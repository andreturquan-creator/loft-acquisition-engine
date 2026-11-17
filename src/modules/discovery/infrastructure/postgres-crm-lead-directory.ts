import { AppError } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import type { CrmLeadDirectory, CrmLeadSummary } from '../application/crm-lead-directory.js';
import {
  isLeadSource,
  isLeadStatus,
  isLeadTimeline,
  isLeadWarmth,
  isLoftType,
  type LeadSource,
  type LeadStatus,
  type LeadTimeline,
  type LeadWarmth,
  type LoftType,
} from '../domain/lead.js';

interface LeadRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly source: string;
  readonly campaign_id: string | null;
  readonly campaign_key: string | null;
  readonly full_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly property_type: string | null;
  readonly loft_type: string | null;
  readonly timeline: string | null;
  readonly budget_cents: number | null;
  readonly bedrooms: number | null;
  readonly status: string;
  readonly warmth: string;
  readonly captured_at: Date | string;
  readonly redacted_at: Date | string | null;
}

const COLUMNS = `id, tenant_id, source, campaign_id, campaign_key, full_name, email, phone,
  postcode, property_type, loft_type, timeline, budget_cents, bedrooms, status, warmth,
  captured_at, redacted_at`;

function corrupt(field: string): AppError {
  return new AppError(`Stored lead has an invalid ${field}`, {
    statusCode: 500,
    code: 'DISCOVERY_DATA_CORRUPT',
    details: { field },
  });
}

function toDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw corrupt(field);
  }
  return date;
}

function toNullableDate(value: Date | string | null, field: string): Date | null {
  return value === null ? null : toDate(value, field);
}

function toSource(value: string): LeadSource {
  if (!isLeadSource(value)) {
    throw corrupt('source');
  }
  return value;
}

function toStatus(value: string): LeadStatus {
  if (!isLeadStatus(value)) {
    throw corrupt('status');
  }
  return value;
}

function toWarmth(value: string): LeadWarmth {
  if (!isLeadWarmth(value)) {
    throw corrupt('warmth');
  }
  return value;
}

function toLoftType(value: string | null): LoftType | null {
  if (value === null) {
    return null;
  }
  if (!isLoftType(value)) {
    throw corrupt('loft_type');
  }
  return value;
}

function toTimeline(value: string | null): LeadTimeline | null {
  if (value === null) {
    return null;
  }
  if (!isLeadTimeline(value)) {
    throw corrupt('timeline');
  }
  return value;
}

function map(row: LeadRow): CrmLeadSummary {
  return {
    leadId: row.id,
    tenantId: row.tenant_id,
    source: toSource(row.source),
    campaignId: row.campaign_id,
    campaignKey: row.campaign_key,
    fullName: row.full_name,
    email: row.email,
    phone: row.phone,
    postcode: row.postcode,
    propertyType: row.property_type,
    loftType: toLoftType(row.loft_type),
    timeline: toTimeline(row.timeline),
    budgetCents: row.budget_cents,
    bedrooms: row.bedrooms,
    status: toStatus(row.status),
    warmth: toWarmth(row.warmth),
    capturedAt: toDate(row.captured_at, 'captured_at'),
    redactedAt: toNullableDate(row.redacted_at, 'redacted_at'),
  };
}

/**
 * Read-only PostgreSQL adapter for the CRM's lead contract.
 *
 * It is tenant-scoped on every path and selects only the columns the CRM needs;
 * the raw provider payload and any provider credential stay inside discovery.
 */
export class PostgresCrmLeadDirectory implements CrmLeadDirectory {
  constructor(private readonly database: Database) {}

  async listCrmLeads(tenantId: string, limit: number): Promise<readonly CrmLeadSummary[]> {
    const result = await this.database.query<LeadRow>(
      `SELECT ${COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1
       ORDER BY captured_at DESC, created_at DESC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(map);
  }

  async findCrmLead(tenantId: string, leadId: string): Promise<CrmLeadSummary | undefined> {
    const result = await this.database.query<LeadRow>(
      `SELECT ${COLUMNS}
       FROM discovery.leads
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, leadId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : map(row);
  }
}
