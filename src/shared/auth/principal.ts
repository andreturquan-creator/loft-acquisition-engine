/**
 * Platform authorization vocabulary shared by the API gateway and the module
 * HTTP adapters.
 *
 * Keeping roles and permissions in the shared kernel lets a module declare what
 * a route needs without importing the platform middleware, while the gateway
 * remains the only place that knows how an identity was authenticated.
 */

export const ROLES = ['owner', 'admin', 'operator'] as const;

export type Role = (typeof ROLES)[number];

export const PERMISSIONS = {
  tenantCreate: 'tenant:create',
  tenantRead: 'tenant:read',
  tenantManage: 'tenant:manage',
  tenantSuspend: 'tenant:suspend',
  tenantClose: 'tenant:close',
  billingRead: 'billing:read',
  billingManage: 'billing:manage',
  discoveryRead: 'discovery:read',
  discoveryManage: 'discovery:manage',
  aiRead: 'ai:read',
  aiManage: 'ai:manage',
  outreachRead: 'outreach:read',
  outreachManage: 'outreach:manage',
  outreachDispatch: 'outreach:dispatch',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

const ALL_PERMISSIONS = Object.values(PERMISSIONS) as readonly Permission[];

/**
 * Least-privilege matrix.
 *
 * - `owner` is the only role that can create or close a tenant.
 * - `admin` runs the account (billing, integrations, scoring, outreach) but
 *   cannot destroy it.
 * - `operator` runs day-to-day lead operations and may connect ad accounts,
 *   manage cadences and dispatch, but cannot see billing or change scoring.
 */
const ADMIN_PERMISSIONS: readonly Permission[] = ALL_PERMISSIONS.filter(
  (permission) => permission !== PERMISSIONS.tenantCreate && permission !== PERMISSIONS.tenantClose,
);

const OPERATOR_PERMISSIONS: readonly Permission[] = [
  PERMISSIONS.tenantRead,
  PERMISSIONS.discoveryRead,
  PERMISSIONS.discoveryManage,
  PERMISSIONS.aiRead,
  PERMISSIONS.outreachRead,
  PERMISSIONS.outreachManage,
  PERMISSIONS.outreachDispatch,
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = Object.freeze({
  owner: ALL_PERMISSIONS,
  admin: ADMIN_PERMISSIONS,
  operator: OPERATOR_PERMISSIONS,
});

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function permissionsForRole(role: Role): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

/**
 * How the principal was established. `signed-token` is the only source that is
 * trusted in production; `development` is synthesised only when AUTH_MODE is
 * `disabled` and the configuration rejects that in production.
 */
export type PrincipalSource = 'signed-token' | 'development';

export interface AuthenticatedPrincipal {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: Role;
  readonly permissions: readonly Permission[];
  readonly source: PrincipalSource;
  readonly tokenId?: string;
  readonly expiresAt?: Date;
  readonly issuer?: string;
}
