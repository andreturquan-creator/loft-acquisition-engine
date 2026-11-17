import type { Role } from '../../../../shared/index.js';
import type { Tenant } from '../../domain/tenant.js';

export interface ProvisionOwner {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
}

export interface NewMember {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly role: Role;
}

export interface MemberRecord {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly role: Role;
  readonly userStatus: 'active' | 'invited' | 'disabled';
}

/**
 * Persistence port owned by the tenant application layer. The PostgreSQL
 * adapter lives in `infrastructure/`; use cases and tests depend only on this
 * interface.
 */
export interface TenantRepository {
  findById(id: string): Promise<Tenant | undefined>;
  findBySlug(slug: string): Promise<Tenant | undefined>;
  list(limit: number): Promise<readonly Tenant[]>;
  insert(tenant: Tenant): Promise<Tenant>;
  update(tenant: Tenant): Promise<Tenant>;
  /**
   * Creates the organisation, its first owner user and the owner membership in
   * one transaction. A partially provisioned client account is not a valid
   * state: the client could not sign in and the slug would be taken.
   */
  provisionClientAccount(tenant: Tenant, owner: ProvisionOwner): Promise<MemberRecord>;
  /** Creates or reuses the user and grants the membership in one transaction. */
  addMember(tenantId: string, member: NewMember): Promise<MemberRecord>;
}
