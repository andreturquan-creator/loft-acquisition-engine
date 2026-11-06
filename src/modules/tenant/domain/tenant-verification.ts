import type { Tenant, TenantStatus } from './tenant.js';

export const TENANT_VERIFICATION_STATUSES = ['verified', 'inactive', 'unknown'] as const;

export type TenantVerificationStatus = (typeof TENANT_VERIFICATION_STATUSES)[number];

/**
 * Answer to "is this tenant allowed to act right now?".
 *
 * This is the only tenant concept other contexts are permitted to depend on.
 * It deliberately carries no name, slug or contact data, so a consumer cannot
 * accidentally build a cross-context projection from tenant-owned PII.
 */
export interface TenantVerification {
  readonly tenantId: string;
  readonly status: TenantVerificationStatus;
  readonly tenantStatus?: TenantStatus;
  readonly checkedAt: Date;
}

/**
 * Pure verification rule. An unknown id is not an error: callers use it to
 * reject work for deleted or never-provisioned tenants without leaking whether
 * the id exists.
 */
export function verifyTenant(
  tenant: Tenant | undefined,
  tenantId: string,
  checkedAt: Date = new Date(),
): TenantVerification {
  if (tenant === undefined) {
    return { tenantId, status: 'unknown', checkedAt };
  }

  return {
    tenantId,
    status: tenant.isActive() ? 'verified' : 'inactive',
    tenantStatus: tenant.status,
    checkedAt,
  };
}
