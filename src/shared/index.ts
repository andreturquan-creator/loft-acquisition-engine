export { AppError, isAppError } from './domain/app-error.js';
export { MODULE_NAMES, MODULE_ORDER } from './contracts/module-name.js';
export type { ModuleName } from './contracts/module-name.js';
export type {
  AppModule,
  HealthStatus,
  ModuleContext,
  ModuleFactory,
  ModuleHealth,
} from './contracts/app-module.js';
export type { Database, DatabaseExecutor, DatabaseQueryResult } from './ports/database.js';
export type { DomainEvent, EventBus, EventHandler } from './ports/event-bus.js';
export type { Logger } from './ports/logger.js';
export type { MembershipVerifier, TenantMembershipRecord } from './ports/membership.js';
export { noopAuditLogger } from './ports/audit.js';
export type { AuditEntry, AuditLogger } from './ports/audit.js';
export {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLES,
  isRole,
  permissionsForRole,
} from './auth/principal.js';
export type {
  AuthenticatedPrincipal,
  Permission,
  PrincipalSource,
  Role,
} from './auth/principal.js';
export { permitAllGuards } from './auth/guards.js';
export type { RequestAuthorizationGuards } from './auth/guards.js';
export { authenticatedTenantId, routeParam } from './auth/tenant-request.js';
