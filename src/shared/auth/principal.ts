/**
 * Platform authorization vocabulary shared by the API gateway and the module
 * HTTP adapters.
 *
 * Keeping roles and permissions in the shared kernel lets a module declare what
 * a route needs without importing the platform middleware, while the gateway
 * remains the only place that knows how an identity was authenticated.
 */

export const ROLES = ['platform_admin', 'owner', 'admin', 'operator'] as const;

export type Role = (typeof ROLES)[number];

export const PERMISSIONS = {
  tenantCreate: 'tenant:create',
  tenantList: 'tenant:list',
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
  crmRead: 'crm:read',
  crmManage: 'crm:manage',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

const ALL_PERMISSIONS = Object.values(PERMISSIONS) as readonly Permission[];

/**
 * Permissions that only a platform operator may hold. Client workspaces are
 * provisioned by the platform, so a workspace owner can neither create another
 * workspace nor enumerate the client book.
 */
const PLATFORM_ONLY_PERMISSIONS: readonly Permission[] = [
  PERMISSIONS.tenantCreate,
  PERMISSIONS.tenantList,
];

/**
 * Least-privilege matrix.
 *
 * - `platform_admin` runs the platform: provision clients, list the book, and
 *   step into any workspace operation.
 * - `owner` runs one workspace and may suspend or close it, but cannot create
 *   or enumerate other tenants.
 * - `admin` runs the account (billing, integrations, scoring, CRM, outreach) but
 *   cannot destroy it.
 * - `operator` runs day-to-day lead and CRM operations, and may connect ad
 *   accounts, manage cadences and dispatch, but cannot see billing or change
 *   scoring.
 */
const PLATFORM_ADMIN_PERMISSIONS: readonly Permission[] = ALL_PERMISSIONS;

const OWNER_PERMISSIONS: readonly Permission[] = ALL_PERMISSIONS.filter(
  (permission) => !PLATFORM_ONLY_PERMISSIONS.includes(permission),
);

const ADMIN_PERMISSIONS: readonly Permission[] = ALL_PERMISSIONS.filter(
  (permission) =>
    permission !== PERMISSIONS.tenantCreate &&
    permission !== PERMISSIONS.tenantList &&
    permission !== PERMISSIONS.tenantClose,
);

const OPERATOR_PERMISSIONS: readonly Permission[] = [
  PERMISSIONS.tenantRead,
  PERMISSIONS.discoveryRead,
  PERMISSIONS.discoveryManage,
  PERMISSIONS.aiRead,
  PERMISSIONS.outreachRead,
  PERMISSIONS.outreachManage,
  PERMISSIONS.outreachDispatch,
  PERMISSIONS.crmRead,
  PERMISSIONS.crmManage,
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = Object.freeze({
  platform_admin: PLATFORM_ADMIN_PERMISSIONS,
  owner: OWNER_PERMISSIONS,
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
 * `development`, is confined to the development tenant, and is rejected by the
 * configuration in production.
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
