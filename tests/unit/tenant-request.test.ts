import { describe, expect, it } from 'vitest';
import { authenticatedTenantId } from '../../src/shared/auth/tenant-request.js';
import type { AuthenticatedPrincipal } from '../../src/shared/auth/principal.js';
import type { Request } from 'express';

/**
 * The tenant-scope boundary.
 *
 * `authenticatedTenantId` is the single place every tenant-scoped handler
 * resolves its tenant. These tests pin the rule that the authenticated
 * principal is authoritative and the URL is only ever corroborating — the exact
 * defect that allowed an unauthenticated caller to reach any tenant by editing
 * the path.
 */

const TENANT = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const OTHER_TENANT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

function principal(tenantId: string, source: 'development' | 'signed-token'): AuthenticatedPrincipal {
  return {
    userId: '00000000-0000-4000-8000-000000000001',
    tenantId,
    role: 'owner',
    permissions: [],
    source,
  };
}

function request(auth: AuthenticatedPrincipal | undefined, tenantId?: string): Request {
  return { auth, params: tenantId === undefined ? {} : { tenantId } } as unknown as Request;
}

function thrown(fn: () => unknown): { statusCode?: number; code?: string } {
  try {
    fn();
  } catch (error) {
    return error as { statusCode?: number; code?: string };
  }
  throw new Error('expected the call to throw');
}

describe('authenticatedTenantId', () => {
  it('returns the principal tenant when the URL carries no tenant', () => {
    expect(authenticatedTenantId(request(principal(TENANT, 'signed-token')))).toBe(TENANT);
  });

  it('accepts a URL tenant that matches the principal', () => {
    expect(authenticatedTenantId(request(principal(TENANT, 'signed-token'), TENANT))).toBe(TENANT);
  });

  it('refuses a URL tenant that differs from a signed principal', () => {
    const error = thrown(() =>
      authenticatedTenantId(request(principal(TENANT, 'signed-token'), OTHER_TENANT)),
    );

    expect(error.statusCode).toBe(403);
    expect(error.code).toBe('TENANT_SCOPE_VIOLATION');
  });

  it('refuses a URL tenant that differs from the development principal', () => {
    // Regression: the development principal previously bypassed the scope check
    // and was handed whatever tenant the URL named.
    const error = thrown(() =>
      authenticatedTenantId(request(principal(TENANT, 'development'), OTHER_TENANT)),
    );

    expect(error.statusCode).toBe(403);
    expect(error.code).toBe('TENANT_SCOPE_VIOLATION');
  });

  it('allows the development principal on its own tenant', () => {
    expect(authenticatedTenantId(request(principal(TENANT, 'development'), TENANT))).toBe(TENANT);
  });

  it('rejects a request with no principal instead of trusting the URL', () => {
    const error = thrown(() => authenticatedTenantId(request(undefined, TENANT)));

    expect(error.statusCode).toBe(401);
  });

  it('rejects a malformed tenant id', () => {
    const error = thrown(() =>
      authenticatedTenantId(request(principal(TENANT, 'signed-token'), 'not-a-uuid')),
    );

    expect(error.statusCode).toBe(400);
    expect(error.code).toBe('INVALID_TENANT_ID');
  });
});
