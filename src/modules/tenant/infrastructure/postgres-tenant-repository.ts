import { AppError } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import { isTenantStatus, Tenant, type TenantStatus } from '../domain/tenant.js';
import type { TenantRepository } from '../application/ports/tenant-repository.js';

const TENANT_COLUMNS = 'id, slug, name, status, created_at, updated_at';

interface TenantRow extends Record<string, unknown> {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function tenantDataCorruption(field: string): AppError {
  return new AppError(`Stored tenant record has an invalid ${field}`, {
    statusCode: 500,
    code: 'TENANT_DATA_CORRUPT',
    details: { field },
  });
}

/**
 * PostgreSQL unique-violation (SQLSTATE 23505) on the slug index. Checking the
 * constraint name instead of the message keeps the mapping stable across server
 * locales and versions, and prevents an (extremely unlikely) id collision from
 * being reported as a slug conflict.
 */
function isTenantSlugConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }

  if ((error as { readonly code?: unknown }).code !== '23505') {
    return false;
  }

  const constraint = (error as { readonly constraint?: unknown }).constraint;
  return constraint === undefined || constraint === 'organizations_slug_uq';
}

function toDate(value: Date | string, field: string): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw tenantDataCorruption(field);
  }
  return date;
}

function toStatus(value: string): TenantStatus {
  if (!isTenantStatus(value)) {
    throw tenantDataCorruption('status');
  }
  return value;
}

function mapTenantRow(row: TenantRow): Tenant {
  return Tenant.reconstitute({
    id: row.id,
    slug: row.slug,
    name: row.name,
    status: toStatus(row.status),
    createdAt: toDate(row.created_at, 'created_at'),
    updatedAt: toDate(row.updated_at, 'updated_at'),
  });
}

function requireTenantRow(rows: readonly TenantRow[]): Tenant {
  const row = rows[0];
  if (row === undefined) {
    throw new AppError('Tenant write returned no row', {
      statusCode: 500,
      code: 'TENANT_WRITE_FAILED',
    });
  }
  return mapTenantRow(row);
}

/**
 * Tenant-owned adapter for `tenant.organizations`.
 *
 * Every statement is parameterized, reads/writes only the `tenant` schema, and
 * uses the injected `Database` port so the module never imports a pool, config
 * or another module's tables.
 */
export class PostgresTenantRepository implements TenantRepository {
  constructor(private readonly database: Database) {}

  async findById(id: string): Promise<Tenant | undefined> {
    const result = await this.database.query<TenantRow>(
      `SELECT ${TENANT_COLUMNS} FROM tenant.organizations WHERE id = $1 LIMIT 1`,
      [id],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapTenantRow(row);
  }

  async findBySlug(slug: string): Promise<Tenant | undefined> {
    const result = await this.database.query<TenantRow>(
      `SELECT ${TENANT_COLUMNS} FROM tenant.organizations WHERE slug = $1 LIMIT 1`,
      [slug],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapTenantRow(row);
  }

  async insert(tenant: Tenant): Promise<Tenant> {
    try {
      const result = await this.database.query<TenantRow>(
        `INSERT INTO tenant.organizations (id, slug, name, status)
         VALUES ($1, $2, $3, $4)
         RETURNING ${TENANT_COLUMNS}`,
        [tenant.id, tenant.slug, tenant.name, tenant.status],
      );

      return requireTenantRow(result.rows);
    } catch (error) {
      if (isTenantSlugConflict(error)) {
        throw AppError.conflict('A tenant with this slug already exists', 'TENANT_SLUG_TAKEN');
      }
      throw error;
    }
  }

  async update(tenant: Tenant): Promise<Tenant> {
    const result = await this.database.query<TenantRow>(
      `UPDATE tenant.organizations
       SET name = $2, status = $3
       WHERE id = $1
       RETURNING ${TENANT_COLUMNS}`,
      [tenant.id, tenant.name, tenant.status],
    );

    const row = result.rows[0];
    if (row === undefined) {
      throw new AppError('Tenant not found', {
        statusCode: 404,
        code: 'TENANT_NOT_FOUND',
      });
    }

    return mapTenantRow(row);
  }
}
