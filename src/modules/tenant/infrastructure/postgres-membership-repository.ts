import { AppError, isRole, type Database } from '../../../shared/index.js';
import type {
  MembershipRepository,
  MembershipRow,
} from '../application/ports/membership-repository.js';

interface MembershipResultRow extends Record<string, unknown> {
  readonly tenant_id: string;
  readonly user_id: string;
  readonly role: string;
  readonly user_status: string;
}

const USER_STATUSES = ['active', 'invited', 'disabled'] as const;

function corrupt(field: string): AppError {
  return new AppError(`Stored tenant membership has an invalid ${field}`, {
    statusCode: 500,
    code: 'TENANT_MEMBERSHIP_CORRUPT',
    details: { field },
  });
}

function toUserStatus(value: string): MembershipRow['userStatus'] {
  if ((USER_STATUSES as readonly string[]).includes(value)) {
    return value as MembershipRow['userStatus'];
  }
  throw corrupt('user_status');
}

/**
 * PostgreSQL adapter for the gateway's membership check.
 *
 * The join on `tenant.users` makes a disabled user fail closed even if their
 * membership row still exists. No other tenant table is touched.
 */
export class PostgresMembershipRepository implements MembershipRepository {
  constructor(private readonly database: Database) {}

  async find(tenantId: string, userId: string): Promise<MembershipRow | undefined> {
    const result = await this.database.query<MembershipResultRow>(
      `SELECT m.tenant_id, m.user_id, m.role, u.status AS user_status
       FROM tenant.memberships m
       JOIN tenant.users u ON u.id = m.user_id
       WHERE m.tenant_id = $1 AND m.user_id = $2
       LIMIT 1`,
      [tenantId, userId],
    );

    const row = result.rows[0];
    if (row === undefined) {
      return undefined;
    }

    if (!isRole(row.role)) {
      throw corrupt('role');
    }

    return {
      tenantId: row.tenant_id,
      userId: row.user_id,
      role: row.role,
      userStatus: toUserStatus(row.user_status),
    };
  }
}
