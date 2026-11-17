import type { RequestHandler } from 'express';
import type { AuthenticatedPrincipal, Permission, Role } from '../../src/shared/index.js';

/**
 * Test-only authentication stand-in.
 *
 * Several adapter tests mount a module router directly, without the gateway's
 * authentication middleware. Since `authenticatedTenantId` now refuses to infer
 * a tenant from the URL, those harnesses must supply a principal explicitly.
 *
 * The principal is marked `development`, which the RBAC guard treats as
 * all-powerful, and is bound to one tenant so the scope check still applies.
 */
export function testPrincipal(
  tenantId: string,
  options: {
    readonly userId?: string;
    readonly role?: Role;
    readonly permissions?: readonly Permission[];
    readonly source?: 'development' | 'signed-token';
  } = {},
): AuthenticatedPrincipal {
  return {
    userId: options.userId ?? '00000000-0000-4000-8000-000000000001',
    tenantId,
    role: options.role ?? 'owner',
    permissions: options.permissions ?? [],
    source: options.source ?? 'development',
  };
}

/** Express middleware that attaches a fixed principal to every request. */
export function withTestPrincipal(tenantId: string, options?: Parameters<typeof testPrincipal>[1]): RequestHandler {
  const principal = testPrincipal(tenantId, options);
  return (request, _response, next) => {
    request.auth = principal;
    next();
  };
}
