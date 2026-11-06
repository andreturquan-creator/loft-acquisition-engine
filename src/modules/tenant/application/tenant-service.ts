import { randomUUID } from 'node:crypto';
import { AppError, type DomainEvent, type EventBus, type Logger } from '../../../shared/index.js';
import { isTenantId, Tenant, type TenantStatus } from '../domain/tenant.js';
import { verifyTenant, type TenantVerification } from '../domain/tenant-verification.js';
import type { TenantRepository } from './ports/tenant-repository.js';

export interface CreateTenantInput {
  readonly name: string;
  readonly slug: string;
}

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

/**
 * Narrow, read-only contract that other contexts (and the composition root) may
 * type against without gaining access to tenant administration use cases.
 */
export interface TenantVerificationService {
  verify(tenantId: string): Promise<TenantVerification>;
}

export interface TenantService extends TenantVerificationService {
  create(input: CreateTenantInput): Promise<TenantSummary>;
  get(tenantId: string): Promise<TenantSummary>;
  rename(tenantId: string, name: string): Promise<TenantSummary>;
  suspend(tenantId: string): Promise<TenantSummary>;
  close(tenantId: string): Promise<TenantSummary>;
}

export const TENANT_EVENT_TYPES = {
  created: 'tenant.organization.created',
  suspended: 'tenant.organization.suspended',
  closed: 'tenant.organization.closed',
} as const;

export type TenantEventType = (typeof TENANT_EVENT_TYPES)[keyof typeof TENANT_EVENT_TYPES];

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

function tenantNotFound(): AppError {
  return new AppError('Tenant not found', {
    statusCode: 404,
    code: 'TENANT_NOT_FOUND',
  });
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
  ) {}

  async create(input: CreateTenantInput): Promise<TenantSummary> {
    const tenant = Tenant.provision({
      id: randomUUID(),
      slug: input.slug,
      name: input.name,
    });

    const existing = await this.repository.findBySlug(tenant.slug);
    if (existing !== undefined) {
      throw AppError.conflict('A tenant with this slug already exists', 'TENANT_SLUG_TAKEN');
    }

    const persisted = await this.repository.insert(tenant);
    await this.publish(TENANT_EVENT_TYPES.created, persisted);
    this.logger.info(
      { tenantId: persisted.id, slug: persisted.slug },
      'tenant organization provisioned',
    );

    return toSummary(persisted);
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

  async suspend(tenantId: string): Promise<TenantSummary> {
    const tenant = await this.requireTenant(tenantId);
    if (tenant.status === 'suspended') {
      return toSummary(tenant);
    }

    const persisted = await this.repository.update(tenant.suspend());
    await this.publish(TENANT_EVENT_TYPES.suspended, persisted);
    this.logger.info({ tenantId: persisted.id }, 'tenant organization suspended');

    return toSummary(persisted);
  }

  async close(tenantId: string): Promise<TenantSummary> {
    const tenant = await this.requireTenant(tenantId);
    if (tenant.status === 'closed') {
      return toSummary(tenant);
    }

    const persisted = await this.repository.update(tenant.close());
    await this.publish(TENANT_EVENT_TYPES.closed, persisted);
    this.logger.info({ tenantId: persisted.id }, 'tenant organization closed');

    return toSummary(persisted);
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

  private async publish(type: TenantEventType, tenant: Tenant): Promise<void> {
    const event: DomainEvent<TenantEventType, Readonly<Record<string, unknown>>> = {
      id: randomUUID(),
      type,
      occurredAt: new Date(),
      tenantId: tenant.id,
      payload: {
        tenantId: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        status: tenant.status,
      },
    };

    await this.eventBus.publish(event);
  }
}
