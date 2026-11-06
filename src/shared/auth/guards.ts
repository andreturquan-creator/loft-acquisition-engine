import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Permission } from './principal.js';

/**
 * Route-level authorization seam injected into module HTTP adapters by the
 * composition root.
 *
 * Modules declare *what* a route needs; the gateway owns *how* that is
 * evaluated. Tests and embedding may omit the guards, in which case the module
 * falls back to `permitAllGuards`; the production composition root always
 * injects the real implementation.
 */
export interface RequestAuthorizationGuards {
  /** Rejects the request unless the principal holds every permission. */
  authorize(...permissions: Permission[]): RequestHandler;
  /** Non-middleware form used by routers to short-circuit expensive work. */
  allows(request: Request, ...permissions: Permission[]): boolean;
}

export const permitAllGuards: RequestAuthorizationGuards = Object.freeze({
  authorize:
    () =>
    (_request: Request, _response: Response, next: NextFunction): void => {
      next();
    },
  allows: () => true,
});
