import { AppError } from '../../../shared/domain/app-error.js';

export const TENANT_STATUSES = ['active', 'suspended', 'closed'] as const;

export type TenantStatus = (typeof TENANT_STATUSES)[number];

/**
 * Mirrors the `tenant.organizations_slug_format` check constraint so invalid
 * slugs fail at the domain boundary instead of surfacing as a database error.
 */
export const TENANT_SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const TENANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const TENANT_NAME_MAX_LENGTH = 160;

export interface TenantSnapshot {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: TenantStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ProvisionTenantInput {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly now?: Date;
}

export function isTenantStatus(value: unknown): value is TenantStatus {
  return typeof value === 'string' && (TENANT_STATUSES as readonly string[]).includes(value);
}

export function isTenantId(value: string): boolean {
  return TENANT_ID_PATTERN.test(value);
}

export function isValidTenantSlug(value: string): boolean {
  return TENANT_SLUG_PATTERN.test(value);
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function invalidTenantName(): AppError {
  return new AppError('Tenant name must be between 1 and 160 characters', {
    statusCode: 400,
    code: 'INVALID_TENANT_NAME',
    details: { field: 'name' },
  });
}

function invalidTenantSlug(): AppError {
  return new AppError(
    'Tenant slug must be lowercase, start and end with a letter or digit, and be at most 63 characters',
    {
      statusCode: 400,
      code: 'INVALID_TENANT_SLUG',
      details: { field: 'slug' },
    },
  );
}

function invalidTenantId(): AppError {
  return new AppError('Tenant id must be a UUID', {
    statusCode: 400,
    code: 'INVALID_TENANT_ID',
    details: { field: 'id' },
  });
}

function tenantDataCorruption(field: string): AppError {
  return new AppError(`Stored tenant record has an invalid ${field}`, {
    statusCode: 500,
    code: 'TENANT_DATA_CORRUPT',
    details: { field },
  });
}

function tenantClosed(action: string): AppError {
  return new AppError(`A closed tenant cannot be ${action}`, {
    statusCode: 409,
    code: 'TENANT_CLOSED',
  });
}

function normalizedName(name: string): string {
  const normalized = name.trim();
  if (normalized.length === 0 || normalized.length > TENANT_NAME_MAX_LENGTH) {
    throw invalidTenantName();
  }
  return normalized;
}

/**
 * Tenant aggregate. Instances are immutable: lifecycle transitions return a new
 * snapshot, which keeps concurrent callers from observing partially mutated
 * state.
 */
export class Tenant {
  private constructor(private readonly snapshot: TenantSnapshot) {}

  /**
   * Creates a new active tenant. The caller supplies the id so the application
   * layer owns identity generation and the domain stays deterministic in tests.
   */
  static provision(input: ProvisionTenantInput): Tenant {
    if (!isTenantId(input.id)) {
      throw invalidTenantId();
    }

    const slug = input.slug.trim().toLowerCase();
    if (!isValidTenantSlug(slug)) {
      throw invalidTenantSlug();
    }

    const name = normalizedName(input.name);
    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw tenantDataCorruption('timestamp');
    }

    return new Tenant({
      id: input.id,
      slug,
      name,
      status: 'active',
      createdAt: new Date(now.getTime()),
      updatedAt: new Date(now.getTime()),
    });
  }

  /**
   * Rebuilds a tenant from persisted state. Invalid rows are treated as data
   * corruption (500) rather than client errors, because the row was written by
   * this module and must satisfy the same invariants.
   */
  static reconstitute(snapshot: TenantSnapshot): Tenant {
    if (!isTenantId(snapshot.id)) {
      throw tenantDataCorruption('id');
    }
    if (!isValidTenantSlug(snapshot.slug)) {
      throw tenantDataCorruption('slug');
    }
    if (!isTenantStatus(snapshot.status)) {
      throw tenantDataCorruption('status');
    }
    if (snapshot.name.trim().length === 0 || snapshot.name.length > TENANT_NAME_MAX_LENGTH) {
      throw tenantDataCorruption('name');
    }
    if (!isValidDate(snapshot.createdAt)) {
      throw tenantDataCorruption('created_at');
    }
    if (!isValidDate(snapshot.updatedAt)) {
      throw tenantDataCorruption('updated_at');
    }

    return new Tenant({
      ...snapshot,
      createdAt: new Date(snapshot.createdAt.getTime()),
      updatedAt: new Date(snapshot.updatedAt.getTime()),
    });
  }

  get id(): string {
    return this.snapshot.id;
  }

  get slug(): string {
    return this.snapshot.slug;
  }

  get name(): string {
    return this.snapshot.name;
  }

  get status(): TenantStatus {
    return this.snapshot.status;
  }

  get createdAt(): Date {
    return new Date(this.snapshot.createdAt.getTime());
  }

  get updatedAt(): Date {
    return new Date(this.snapshot.updatedAt.getTime());
  }

  isActive(): boolean {
    return this.snapshot.status === 'active';
  }

  rename(name: string, now: Date = new Date()): Tenant {
    if (this.snapshot.status === 'closed') {
      throw tenantClosed('renamed');
    }

    return new Tenant({
      ...this.snapshot,
      name: normalizedName(name),
      updatedAt: new Date(now.getTime()),
    });
  }

  suspend(now: Date = new Date()): Tenant {
    if (this.snapshot.status === 'closed') {
      throw tenantClosed('suspended');
    }
    if (this.snapshot.status === 'suspended') {
      return this;
    }

    return new Tenant({
      ...this.snapshot,
      status: 'suspended',
      updatedAt: new Date(now.getTime()),
    });
  }

  close(now: Date = new Date()): Tenant {
    if (this.snapshot.status === 'closed') {
      return this;
    }

    return new Tenant({
      ...this.snapshot,
      status: 'closed',
      updatedAt: new Date(now.getTime()),
    });
  }
}
