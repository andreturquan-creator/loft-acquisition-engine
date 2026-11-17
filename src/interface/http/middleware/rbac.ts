import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  AppError,
  type Permission,
  type RequestAuthorizationGuards,
} from '../../../shared/index.js';

function unauthorized(): AppError {
  return new AppError('Authentication is required', {
    statusCode: 401,
    code: 'UNAUTHORIZED',
  });
}

/**
 * Route-level RBAC.
 *
 * The principal is produced by `createAuthenticationMiddleware`; this module
 * only answers "may this principal perform this operation?". A development
 * principal (AUTH_MODE=development) holds every permission but remains scoped
 * to the development tenant by `authenticatedTenantId`; configuration
 * validation refuses that mode in production.
 */
export function createAuthorizationGuards(): RequestAuthorizationGuards {
  function allows(request: Request, ...permissions: readonly Permission[]): boolean {
    const principal = request.auth;
    if (principal === undefined) {
      return false;
    }
    if (principal.source === 'development') {
      return true;
    }
    return permissions.every((permission) => principal.permissions.includes(permission));
  }

  function authorize(...permissions: readonly Permission[]): RequestHandler {
    return (request: Request, _response: Response, next: NextFunction): void => {
      const principal = request.auth;
      if (principal === undefined) {
        next(unauthorized());
        return;
      }
      if (principal.source === 'development') {
        next();
        return;
      }

      const missing = permissions.filter(
        (permission) => !principal.permissions.includes(permission),
      );
      if (missing.length > 0) {
        next(
          new AppError('The authenticated role does not grant access to this operation', {
            statusCode: 403,
            code: 'INSUFFICIENT_ROLE',
            details: { role: principal.role, required: permissions, missing },
          }),
        );
        return;
      }
      next();
    };
  }

  return { authorize, allows };
}
