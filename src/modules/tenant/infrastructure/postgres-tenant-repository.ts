import { AppError, isRole, type DatabaseExecutor } from '../../../shared/index.js';
import type { Database } from '../../../shared/ports/database.js';
import { isTenantStatus, Tenant, type TenantStatus } from '../domain/tenant.js';
import type {
  MemberRecord,
  NewMember,
  ProvisionOwner,
  TenantRepository,
} from '../application/ports/tenant-repository.js';

const TENANT_COLUMNS = 'id, slug, name, status, created_at, updated_at';
const USER_COLUMNS = 'id, email, display_name, status';
const USER_STATUSES = ['active', 'invited', 'disabled'] as const;

interface TenantRow extends Record<string, unknown> {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface UserRow extends Record<string, unknown> {
  readonly id: string;
  readonly email: string;
  readonly display_name: string | null;
  readonly status: string;
}

function tenantDataCorruption(field: string): AppError {
  return new AppError(`Stored tenant record has an invalid ${field}`, {
    statusCode: 500,
    code: 'TENANT_DATA_CORRUPT',
    details: { field },
  });
}

function membershipDataCorruption(field: string): AppError {
  return new AppError(`Stored tenant membership has an invalid ${field}`, {
    statusCode: 500,
    code: 'TENANT_MEMBERSHIP_CORRUPT',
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

function toUserStatus(value: string): MemberRecord['userStatus'] {
  if ((USER_STATUSES as readonly string[]).includes(value)) {
    return value as MemberRecord['userStatus'];
  }
  throw membershipDataCorruption('user_status');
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

function mapMemberRow(row: UserRow, role: string): MemberRecord {
  if (!isRole(role)) {
    throw membershipDataCorruption('role');
  }

  return {
    userId: row.id,
    email: row.email,
    displayName: row.display_name,
    role,
    userStatus: toUserStatus(row.status),
  };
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

function requireUserRow(rows: readonly UserRow[]): UserRow {
  const row = rows[0];
  if (row === undefined) {
    throw new AppError('Tenant user write returned no row', {
      statusCode: 500,
      code: 'TENANT_USER_WRITE_FAILED',
    });
  }
  return row;
}

/**
 * Inserts a user or reuses the existing account with the same email.
 *
 * Platform identities are global (`tenant.users` is keyed by lower(email)); a
 * person can hold memberships in several workspaces. Reusing the row is what
 * makes "invite the same surveyor to a second client" idempotent.
 */
async function upsertUser(
  executor: DatabaseExecutor,
  user: { readonly id: string; readonly email: string; readonly displayName: string | null },
): Promise<UserRow> {
  const result = await executor.query<UserRow>(
    `INSERT INTO tenant.users (id, email, display_name, status)
     VALUES ($1, $2, $3, 'active')
     ON CONFLICT (lower(email)) DO UPDATE
       SET display_name = COALESCE(EXCLUDED.display_name, tenant.users.display_name)
     RETURNING ${USER_COLUMNS}`,
    [user.id, user.email, user.displayName],
  );

  return requireUserRow(result.rows);
}

/**
 * Tenant-owned adapter for `tenant.organizations`, `tenant.users` and
 * `tenant.memberships`.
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

  async list(limit: number): Promise<readonly Tenant[]> {
    const result = await this.database.query<TenantRow>(
      `SELECT ${TENANT_COLUMNS}
       FROM tenant.organizations
       ORDER BY created_at DESC, id ASC
       LIMIT $1`,
      [limit],
    );

    return result.rows.map(mapTenantRow);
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

  async provisionClientAccount(tenant: Tenant, owner: ProvisionOwner): Promise<MemberRecord> {
    return this.database.transaction(async (transaction) => {
      try {
        await transaction.query(
          `INSERT INTO tenant.organizations (id, slug, name, status)
           VALUES ($1, $2, $3, $4)`,
          [tenant.id, tenant.slug, tenant.name, tenant.status],
        );
      } catch (error) {
        if (isTenantSlugConflict(error)) {
          throw AppError.conflict('A tenant with this slug already exists', 'TENANT_SLUG_TAKEN');
        }
        throw error;
      }

      const user = await upsertUser(transaction, owner);

      await transaction.query(
        `INSERT INTO tenant.memberships (tenant_id, user_id, role)
         VALUES ($1, $2, 'owner')
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = 'owner'`,
        [tenant.id, user.id],
      );

      return mapMemberRow(user, 'owner');
    });
  }

  async addMember(tenantId: string, member: NewMember): Promise<MemberRecord> {
    return this.database.transaction(async (transaction) => {
      const user = await upsertUser(transaction, member);

      await transaction.query(
        `INSERT INTO tenant.memberships (tenant_id, user_id, role)
         VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [tenantId, user.id, member.role],
      );

      return mapMemberRow(user, member.role);
    });
  }
}
