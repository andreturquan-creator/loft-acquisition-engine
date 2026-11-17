import { describe, expect, it, vi } from 'vitest';
import type {
  MemberRecord,
  NewMember,
  ProvisionOwner,
  TenantRepository,
} from '../../src/modules/tenant/application/ports/tenant-repository.js';
import { DefaultTenantService } from '../../src/modules/tenant/application/tenant-service.js';
import { Tenant } from '../../src/modules/tenant/domain/tenant.js';
import { TenantModule } from '../../src/modules/tenant/index.js';
import type {
  Database,
  DomainEvent,
  EventBus,
  Logger,
  ModuleContext,
} from '../../src/shared/index.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const UNKNOWN_TENANT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

class InMemoryTenantRepository implements TenantRepository {
  private readonly tenants = new Map<string, Tenant>();

  findById(id: string): Promise<Tenant | undefined> {
    return Promise.resolve(this.tenants.get(id));
  }

  findBySlug(slug: string): Promise<Tenant | undefined> {
    return Promise.resolve([...this.tenants.values()].find((tenant) => tenant.slug === slug));
  }

  insert(tenant: Tenant): Promise<Tenant> {
    this.tenants.set(tenant.id, tenant);
    return Promise.resolve(tenant);
  }

  update(tenant: Tenant): Promise<Tenant> {
    this.tenants.set(tenant.id, tenant);
    return Promise.resolve(tenant);
  }

  list(limit: number): Promise<readonly Tenant[]> {
    return Promise.resolve([...this.tenants.values()].slice(0, limit));
  }

  provisionClientAccount(tenant: Tenant, owner: ProvisionOwner): Promise<MemberRecord> {
    this.tenants.set(tenant.id, tenant);
    return Promise.resolve({
      userId: owner.id,
      email: owner.email,
      displayName: owner.displayName,
      role: 'owner',
      userStatus: 'active',
    });
  }

  addMember(tenantId: string, member: NewMember): Promise<MemberRecord> {
    this.tenants.get(tenantId);
    return Promise.resolve({
      userId: member.id,
      email: member.email,
      displayName: member.displayName,
      role: member.role,
      userStatus: 'active',
    });
  }

  all(): readonly Tenant[] {
    return [...this.tenants.values()];
  }
}

function createLogger(): Logger {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
}

function createEventBus(): { bus: EventBus; events: DomainEvent[] } {
  const events: DomainEvent[] = [];
  const bus: EventBus = {
    publish(event) {
      events.push(event);
      return Promise.resolve();
    },
    subscribe() {
      return () => undefined;
    },
  };

  return { bus, events };
}

function createService(): {
  service: DefaultTenantService;
  repository: InMemoryTenantRepository;
  events: DomainEvent[];
} {
  const repository = new InMemoryTenantRepository();
  const { bus, events } = createEventBus();

  return {
    service: new DefaultTenantService(repository, bus, createLogger()),
    repository,
    events,
  };
}

describe('Tenant aggregate', () => {
  it('normalizes slug and name when provisioning', () => {
    const tenant = Tenant.provision({
      id: TENANT_ID,
      slug: '  Acme-Lofts  ',
      name: '  Acme Lofts  ',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });

    expect(tenant.slug).toBe('acme-lofts');
    expect(tenant.name).toBe('Acme Lofts');
    expect(tenant.status).toBe('active');
    expect(tenant.createdAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  it('rejects a slug that cannot be stored by the schema', () => {
    expect(() =>
      Tenant.provision({ id: TENANT_ID, slug: 'Acme Lofts', name: 'Acme Lofts' }),
    ).toThrowError(/Tenant slug/);
  });

  it('keeps closed tenants terminal', () => {
    const tenant = Tenant.provision({ id: TENANT_ID, slug: 'acme', name: 'Acme' }).close();

    expect(tenant.status).toBe('closed');
    expect(() => tenant.suspend()).toThrowError(/closed tenant/);
  });
});

describe('Tenant service', () => {
  it('provisions a tenant and publishes tenant.organization.created', async () => {
    const { service, repository, events } = createService();

    const summary = await service.create({ name: 'Acme Lofts', slug: 'Acme-Lofts' });

    expect(summary).toMatchObject({
      slug: 'acme-lofts',
      name: 'Acme Lofts',
      status: 'active',
    });
    expect(repository.all()).toHaveLength(1);
    expect(events).toEqual([
      expect.objectContaining({
        type: 'tenant.organization.created',
        tenantId: summary.id,
      }),
    ]);
  });

  it('rejects a duplicate slug with a conflict', async () => {
    const { service } = createService();
    await service.create({ name: 'Acme', slug: 'acme' });

    await expect(service.create({ name: 'Other', slug: 'ACME' })).rejects.toMatchObject({
      code: 'TENANT_SLUG_TAKEN',
      statusCode: 409,
    });
  });

  it('verifies active, suspended and unknown tenants', async () => {
    const { service } = createService();
    const created = await service.create({ name: 'Acme', slug: 'acme' });

    await expect(service.verify(created.id)).resolves.toMatchObject({
      status: 'verified',
      tenantStatus: 'active',
    });

    await service.suspend(created.id);
    await expect(service.verify(created.id)).resolves.toMatchObject({
      status: 'inactive',
      tenantStatus: 'suspended',
    });

    await expect(service.verify('not-a-uuid')).resolves.toMatchObject({ status: 'unknown' });
    await expect(service.verify(UNKNOWN_TENANT_ID)).resolves.toMatchObject({
      status: 'unknown',
      tenantId: UNKNOWN_TENANT_ID,
    });
  });

  it('renames an active tenant and refuses to rename a closed one', async () => {
    const { service } = createService();
    const created = await service.create({ name: 'Acme', slug: 'acme' });

    await expect(service.rename(created.id, '  Acme Renamed  ')).resolves.toMatchObject({
      name: 'Acme Renamed',
    });

    await service.close(created.id);
    await expect(service.rename(created.id, 'Nope')).rejects.toMatchObject({
      code: 'TENANT_CLOSED',
      statusCode: 409,
    });
  });

  it('returns a 404 for an unknown tenant and 400 for a malformed id', async () => {
    const { service } = createService();

    await expect(service.get(UNKNOWN_TENANT_ID)).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
      statusCode: 404,
    });
    await expect(service.get('not-a-uuid')).rejects.toMatchObject({
      code: 'INVALID_TENANT_ID',
      statusCode: 400,
    });
  });

  it('emits lifecycle events once per transition', async () => {
    const { service, events } = createService();
    const created = await service.create({ name: 'Acme', slug: 'acme' });

    await service.close(created.id);
    await service.close(created.id);

    expect(events.map((event) => event.type)).toEqual([
      'tenant.organization.created',
      'tenant.organization.closed',
    ]);
  });
});

describe('TenantModule', () => {
  it('exposes the AppModule contract and lifecycle-aware health', () => {
    const { bus } = createEventBus();
    const database: Database = {
      query: vi.fn(),
      transaction: vi.fn(),
      ping: vi.fn(() => Promise.resolve()),
      close: vi.fn(() => Promise.resolve()),
    };
    const context: ModuleContext = { logger: createLogger(), database, eventBus: bus };
    const module = new TenantModule(context);

    expect(module.name).toBe('tenant');
    expect(module.mountPath).toBe('/tenants');
    expect(module.register()).toBe(module.router);
    expect(module.health().status).toBe('degraded');

    module.start();
    expect(module.health().status).toBe('up');

    module.stop();
    expect(module.health().status).toBe('degraded');
  });
});

describe('Membership grant authorisation', () => {
  const ACTOR = '11111111-1111-4111-8111-111111111111';

  async function tenantService(): Promise<{
    service: DefaultTenantService;
    tenantId: string;
  }> {
    const { service } = createService();
    const tenant = await service.create({ name: 'Acme', slug: 'acme' });
    return { service, tenantId: tenant.id };
  }

  it('stops an owner from minting another owner', async () => {
    const { service, tenantId } = await tenantService();

    await expect(
      service.addMember(tenantId, {
        email: 'peer@acme.example',
        role: 'owner',
        actorRole: 'owner',
        actorUserId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: 'ROLE_ESCALATION_BLOCKED', statusCode: 403 });
  });

  it('stops an admin from minting an admin or an owner', async () => {
    const { service, tenantId } = await tenantService();

    for (const role of ['owner', 'admin'] as const) {
      await expect(
        service.addMember(tenantId, {
          email: `escalate-${role}@acme.example`,
          role,
          actorRole: 'admin',
          actorUserId: ACTOR,
        }),
      ).rejects.toMatchObject({ code: 'ROLE_ESCALATION_BLOCKED' });
    }
  });

  it('lets a platform administrator grant owner', async () => {
    const { service, tenantId } = await tenantService();

    const member = await service.addMember(tenantId, {
      email: 'second-owner@acme.example',
      role: 'owner',
      actorRole: 'platform_admin',
      actorUserId: ACTOR,
    });

    expect(member.role).toBe('owner');
  });

  it('never accepts platform_admin as a membership role through the API', async () => {
    const { service, tenantId } = await tenantService();

    await expect(
      service.addMember(tenantId, {
        email: 'sneaky@acme.example',
        role: 'platform_admin' as never,
        actorRole: 'platform_admin',
        actorUserId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_MEMBER_ROLE', statusCode: 400 });
  });
});
