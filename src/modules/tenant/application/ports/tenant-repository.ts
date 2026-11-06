import type { Tenant } from '../../domain/tenant.js';

/**
 * Persistence port owned by the tenant application layer. The PostgreSQL
 * adapter lives in `infrastructure/`; use cases and tests depend only on this
 * interface.
 */
export interface TenantRepository {
  findById(id: string): Promise<Tenant | undefined>;
  findBySlug(slug: string): Promise<Tenant | undefined>;
  insert(tenant: Tenant): Promise<Tenant>;
  update(tenant: Tenant): Promise<Tenant>;
}
