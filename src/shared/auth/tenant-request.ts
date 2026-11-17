import type { Request } from 'express';
import { AppError } from '../domain/app-error.js';

const TENANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Reads a single path parameter. Express 5 types route parameters as
 * `string | string[] | undefined`; a repeated parameter has no meaning for the
 * identifiers used here, so the first value wins and non-strings are ignored.
 */
export function routeParam(request: Request, name: string): string | undefined {
  const value: unknown = request.params[name];
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return undefined;
}

function invalidTenantId(detail: string): AppError {
  return new AppError(detail, {
    statusCode: 400,
    code: 'INVALID_TENANT_ID',
    details: { field: 'tenantId' },
  });
}

/**
 * Resolves the tenant an HTTP operation may act on.
 *
 * The authenticated principal is the **only** source of tenant identity. A
 * `:tenantId` route parameter is accepted only as a *corroborating* value: it
 * must be a well-formed UUID and must equal the principal's tenant, otherwise
 * the request fails before any use case runs. The parameter stays in the URLs
 * for readability and caching but can never widen access — not for an OIDC or
 * HMAC principal, and not for the development principal either.
 *
 * A request with no principal is rejected rather than falling back to the path,
 * so a route mounted outside the authentication middleware fails closed.
 */
export function authenticatedTenantId(request: Request): string {
  const principal = request.auth;
  const raw = routeParam(request, 'tenantId');

  if (principal === undefined) {
    throw AppError.unauthorized('A tenant context is required');
  }

  if (raw !== undefined) {
    if (!TENANT_ID_PATTERN.test(raw)) {
      throw invalidTenantId('tenantId must be a UUID');
    }
    if (raw !== principal.tenantId) {
      throw new AppError('The requested tenant does not match the authenticated tenant', {
        statusCode: 403,
        code: 'TENANT_SCOPE_VIOLATION',
        details: { field: 'tenantId' },
      });
    }
  }

  return principal.tenantId;
}
