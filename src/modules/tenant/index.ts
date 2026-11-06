/**
 * Public surface of the tenant bounded context.
 *
 * The composition root mounts the context through `createTenantModule`.
 * `billing` is the only context allowed to import this file, and only for the
 * verification contract; all other integration is event-based. The `Tenant`
 * aggregate, repository, schema and HTTP internals stay private.
 */
export { createTenantModule, TenantModule } from './tenant.module.js';

export type { TenantStatus } from './domain/tenant.js';
export type { TenantVerification, TenantVerificationStatus } from './domain/tenant-verification.js';
export type { TenantVerificationService } from './application/tenant-service.js';
