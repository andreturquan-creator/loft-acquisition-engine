import { randomUUID } from 'node:crypto';
import {
  AppError,
  type AuditLogger,
  type DomainEvent,
  type EventBus,
  type Logger,
  type Role,
} from '../../../shared/index.js';
import { isTenantId, Tenant, type TenantStatus } from '../domain/tenant.js';
import { verifyTenant, type TenantVerification } from '../domain/tenant-verification.js';
import type {
  MemberRecord,
  NewMember,
  ProvisionOwner,
  TenantRepository,
} from './ports/tenant-repository.js';

export interface CreateTenantInput {
  readonly name: string;
  readonly slug: string;
}

export interface CreateClientAccountInput extends CreateTenantInput {
  readonly ownerEmail: string;
  readonly ownerName?: string;
  /** Platform operator performing the provisioning, recorded in the audit trail. */
  readonly actorUserId?: string;
}

export interface AddMemberInput {
  readonly email: string;
  readonly displayName?: string;
  readonly role: MemberRole;
  /** Role of the authenticated caller, used to block privilege escalation. */
  readonly actorRole: Role;
  /** Caller recorded in the audit trail. */
  readonly actorUserId: string;
}

/** `platform_admin` is never granted through the tenant API. */
export const ASSIGNABLE_MEMBER_ROLES = ['owner', 'admin', 'operator'] as const;

/**
 * Which membership roles a given actor role may grant.
 *
 * Without this, any `admin` could POST themselves or an accomplice to `owner`
 * and then demote the incumbent — a tenant takeover that the route guard alone
 * does not prevent, because `tenant:manage` is held by owners *and* admins.
 */
const ASSIGNABLE_BY_ROLE: Readonly<Record<Role, readonly MemberRole[]>> = {
  platform_admin: ['owner', 'admin', 'operator'],
  owner: ['admin', 'operator'],
  admin: ['operator'],
  operator: [],
};

export type MemberRole = (typeof ASSIGNABLE_MEMBER_ROLES)[number];

/**
 * Read model returned by the tenant application layer. It is a DTO, not the
 * aggregate: serialization concerns stay at the HTTP boundary and the entity
 * never leaks outside the module.
 */
export interface TenantSummary {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: TenantStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ClientAccountSummary extends TenantSummary {
  readonly ownerUserId: string;
  readonly ownerEmail: string;
}

export interface MemberSummary {
  readonly tenantId: string;
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly role: Role;
  readonly userStatus: 'active' | 'invited' | 'disabled';
}

/**
 * Slug-addressed tenant projection used by the public enquiry endpoint.
 *
 * It exposes no administration surface: a caller can resolve a marketing slug
 * to the organisation that owns it, nothing more.
 */
export interface TenantDirectoryEntry {
  readonly tenantId: string;
  readonly slug: string;
  readonly name: string;
  readonly status: TenantStatus;
}

export interface TenantDirectory {
  resolveBySlug(slug: string): Promise<TenantDirectoryEntry | undefined>;
}

/**
 * Narrow, read-only contract that other contexts (and the composition root) may
 * type against without gaining access to tenant administration use cases.
 */
export interface TenantVerificationService {
  verify(tenantId: string): Promise<TenantVerification>;
}

export interface TenantService extends TenantVerificationService, TenantDirectory {
  create(input: CreateTenantInput): Promise<TenantSummary>;
  createClientAccount(input: CreateClientAccountInput): Promise<ClientAccountSummary>;
  list(limit?: number): Promise<readonly TenantSummary[]>;
  addMember(tenantId: string, input: AddMemberInput): Promise<MemberSummary>;
  get(tenantId: string): Promise<TenantSummary>;
  rename(tenantId: string, name: string): Promise<TenantSummary>;
  suspend(tenantId: string): Promise<TenantSummary>;
  close(tenantId: string): Promise<TenantSummary>;
}

export const TENANT_EVENT_TYPES = {
  created: 'tenant.organization.created',
  suspended: 'tenant.organization.suspended',
  closed: 'tenant.organization.closed',
  memberAdded: 'tenant.membership.added',
} as const;

export type TenantEventType = (typeof TENANT_EVENT_TYPES)[keyof typeof TENANT_EVENT_TYPES];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const EMAIL_MAX_LENGTH = 254;
const MAX_LIST_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 50;

function toSummary(tenant: Tenant): TenantSummary {
  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    status: tenant.status,
    createdAt: tenant.createdAt,
    updatedAt: tenant.updatedAt,
  };
}

function toMemberSummary(tenantId: string, member: MemberRecord): MemberSummary {
  return {
    tenantId,
    userId: member.userId,
    email: member.email,
    displayName: member.displayName,
    role: member.role,
    userStatus: member.userStatus,
  };
}

function tenantNotFound(): AppError {
  return new AppError('Tenant not found', {
    statusCode: 404,
    code: 'TENANT_NOT_FOUND',
  });
}

function normalizeEmail(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > EMAIL_MAX_LENGTH) {
    throw new AppError('A valid email address is required', {
      statusCode: 400,
      code: 'INVALID_EMAIL',
      details: { field: 'email' },
    });
  }
  if (!EMAIL_PATTERN.test(normalized)) {
    throw new AppError('A valid email address is required', {
      statusCode: 400,
      code: 'INVALID_EMAIL',
      details: { field: 'email' },
    });
  }
  return normalized;
}

function normalizeDisplayName(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length > 160) {
    throw new AppError('Display name must be at most 160 characters', {
      statusCode: 400,
      code: 'INVALID_DISPLAY_NAME',
      details: { field: 'displayName' },
    });
  }
  return normalized;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return DEFAULT_LIST_LIMIT;
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new AppError(`Limit must be between 1 and ${MAX_LIST_LIMIT}`, {
      statusCode: 400,
      code: 'INVALID_LIST_LIMIT',
      details: { field: 'limit' },
    });
  }
  return limit;
}

function validateAssignableRole(role: string): MemberRole {
  if (!(ASSIGNABLE_MEMBER_ROLES as readonly string[]).includes(role)) {
    throw new AppError('Role must be owner, admin or operator', {
      statusCode: 400,
      code: 'INVALID_MEMBER_ROLE',
      details: { field: 'role', allowed: ASSIGNABLE_MEMBER_ROLES },
    });
  }
  return role as MemberRole;
}

/**
 * Rejects a membership grant that would escalate the caller's own authority.
 *
 * `platform_admin` cannot be granted here at all; `owner` can only be granted
 * by a platform administrator, and an `admin` can only add operators.
 */
function assertCanAssignRole(actorRole: Role, role: MemberRole): void {
  const allowed = ASSIGNABLE_BY_ROLE[actorRole];
  if (!allowed.includes(role)) {
    throw new AppError('Your role cannot grant that membership role', {
      statusCode: 403,
      code: 'ROLE_ESCALATION_BLOCKED',
      details: { field: 'role', actorRole, allowed },
    });
  }
}

/**
 * Tenant use cases. Dependencies are injected ports so the module can be tested
 * with in-memory adapters and never imports the composition root, config or
 * concrete infrastructure.
 */
export class DefaultTenantService implements TenantService {
  constructor(
    private readonly repository: TenantRepository,
    private readonly eventBus: EventBus,
    private readonly logger: Logger,
    private readonly audit?: AuditLogger,
  ) {}

  async create(input: CreateTenantInput): Promise<TenantSummary> {
    const tenant = this.provision(input);

    const existing = await this.repository.findBySlug(tenant.slug);
    if (existing !== undefined) {
      throw AppError.conflict('A tenant with this slug already exists', 'TENANT_SLUG_TAKEN');
    }

    const persisted = await this.repository.insert(tenant);
    await this.publish(TENANT_EVENT_TYPES.created, persisted, {
      tenantId: persisted.id,
      slug: persisted.slug,
      status: persisted.status,
    });
    await this.audit?.record({
      tenantId: persisted.id,
      actorUserId: null,
      action: 'tenant.organization.created',
      resourceType: 'tenant',
      resourceId: persisted.id,
      metadata: { slug: persisted.slug, ownerProvisioned: false },
      occurredAt: new Date(),
    });
    this.logger.info(
      { tenantId: persisted.id, slug: persisted.slug },
      'tenant organization provisioned',
    );

    return toSummary(persisted);
  }

  /**
   * Provisions a client workspace and its first owner login atomically.
   *
   * This is the administrator's "create client account" flow: without the owner
   * membership the client could authenticate at the IdP but the gateway would
   * reject every request with `TENANT_ACCESS_DENIED`.
   */
  async createClientAccount(input: CreateClientAccountInput): Promise<ClientAccountSummary> {
    const tenant = this.provision(input);
    const ownerEmail = normalizeEmail(input.ownerEmail);
    const owner: ProvisionOwner = {
      id: randomUUID(),
      email: ownerEmail,
      displayName: normalizeDisplayName(input.ownerName),
    };

    const existing = await this.repository.findBySlug(tenant.slug);
    if (existing !== undefined) {
      throw AppError.conflict('A tenant with this slug already exists', 'TENANT_SLUG_TAKEN');
    }

    const member = await this.repository.provisionClientAccount(tenant, owner);
    await this.publish(TENANT_EVENT_TYPES.created, tenant, {
      tenantId: tenant.id,
      slug: tenant.slug,
      status: tenant.status,
      ownerUserId: member.userId,
    });
    await this.audit?.record({
      tenantId: tenant.id,
      actorUserId: input.actorUserId ?? owner.id,
      action: 'tenant.client_account.provisioned',
      resourceType: 'tenant',
      resourceId: tenant.id,
      metadata: { slug: tenant.slug, ownerEmail, ownerUserId: member.userId },
      occurredAt: new Date(),
    });
    this.logger.info(
      { tenantId: tenant.id, slug: tenant.slug, ownerUserId: member.userId },
      'client account provisioned',
    );

    return { ...toSummary(tenant), ownerUserId: member.userId, ownerEmail };
  }

  async list(limit?: number): Promise<readonly TenantSummary[]> {
    const tenants = await this.repository.list(normalizeLimit(limit));
    return tenants.map(toSummary);
  }

  async addMember(tenantId: string, input: AddMemberInput): Promise<MemberSummary> {
    const tenant = await this.requireTenant(tenantId);
    const role = validateAssignableRole(input.role);
    assertCanAssignRole(input.actorRole, role);
    const email = normalizeEmail(input.email);
    const member: NewMember = {
      id: randomUUID(),
      email,
      displayName: normalizeDisplayName(input.displayName),
      role,
    };

    const persisted = await this.repository.addMember(tenant.id, member);
    await this.publish(TENANT_EVENT_TYPES.memberAdded, tenant, {
      tenantId: tenant.id,
      userId: persisted.userId,
      role: persisted.role,
    });
    await this.audit?.record({
      tenantId: tenant.id,
      actorUserId: input.actorUserId,
      action: 'tenant.member.added',
      resourceType: 'membership',
      resourceId: persisted.userId,
      metadata: {
        role: persisted.role,
        email: persisted.email,
        actorRole: input.actorRole,
      },
      occurredAt: new Date(),
    });
    this.logger.info(
      { tenantId: tenant.id, userId: persisted.userId, role: persisted.role },
      'tenant member granted',
    );

    return toMemberSummary(tenant.id, persisted);
  }

  async get(tenantId: string): Promise<TenantSummary> {
    return toSummary(await this.requireTenant(tenantId));
  }

  async rename(tenantId: string, name: string): Promise<TenantSummary> {
    const tenant = await this.requireTenant(tenantId);
    const persisted = await this.repository.update(tenant.rename(name));
    this.logger.info({ tenantId: persisted.id }, 'tenant organization renamed');

    return toSummary(persisted);
  }

  async verify(tenantId: string): Promise<TenantVerification> {
    if (!isTenantId(tenantId)) {
      // Malformed ids cannot match a row; report them as unknown rather than
      // turning a lookup into a client error.
      return verifyTenant(undefined, tenantId);
    }

    return verifyTenant(await this.repository.findById(tenantId), tenantId);
  }

  async resolveBySlug(slug: string): Promise<TenantDirectoryEntry | undefined> {
    const normalized = slug.trim().toLowerCase();
    if (normalized.length === 0 || normalized.length > 63) {
      return undefined;
    }

    const tenant = await this.repository.findBySlug(normalized);
    return tenant === undefined
      ? undefined
      : {
          tenantId: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          status: tenant.status,
        };
  }

  async suspend(tenantId: string): Promise<TenantSummary> {
    const tenant = await this.requireTenant(tenantId);
    if (tenant.status === 'suspended') {
      return toSummary(tenant);
    }

    const persisted = await this.repository.update(tenant.suspend());
    await this.publish(TENANT_EVENT_TYPES.suspended, persisted, {
      tenantId: persisted.id,
      slug: persisted.slug,
      name: persisted.name,
      status: persisted.status,
    });
    this.logger.info({ tenantId: persisted.id }, 'tenant organization suspended');

    return toSummary(persisted);
  }

  async close(tenantId: string): Promise<TenantSummary> {
    const tenant = await this.requireTenant(tenantId);
    if (tenant.status === 'closed') {
      return toSummary(tenant);
    }

    const persisted = await this.repository.update(tenant.close());
    await this.publish(TENANT_EVENT_TYPES.closed, persisted, {
      tenantId: persisted.id,
      slug: persisted.slug,
      name: persisted.name,
      status: persisted.status,
    });
    this.logger.info({ tenantId: persisted.id }, 'tenant organization closed');

    return toSummary(persisted);
  }

  private provision(input: CreateTenantInput): Tenant {
    return Tenant.provision({
      id: randomUUID(),
      slug: input.slug,
      name: input.name,
    });
  }

  private async requireTenant(tenantId: string): Promise<Tenant> {
    if (!isTenantId(tenantId)) {
      throw new AppError('Tenant id must be a UUID', {
        statusCode: 400,
        code: 'INVALID_TENANT_ID',
        details: { field: 'tenantId' },
      });
    }

    const tenant = await this.repository.findById(tenantId);
    if (tenant === undefined) {
      throw tenantNotFound();
    }

    return tenant;
  }

  private async publish(
    type: TenantEventType,
    tenant: Tenant,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const event: DomainEvent<TenantEventType, Readonly<Record<string, unknown>>> = {
      id: randomUUID(),
      type,
      occurredAt: new Date(),
      tenantId: tenant.id,
      payload,
    };

    await this.eventBus.publish(event);
  }
}
