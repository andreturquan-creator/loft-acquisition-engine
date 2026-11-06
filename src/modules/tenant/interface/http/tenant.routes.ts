import { Router } from 'express';
import { z } from 'zod';
import {
  PERMISSIONS,
  authenticatedTenantId,
  permitAllGuards,
  type RequestAuthorizationGuards,
} from '../../../../shared/index.js';
import type { TenantService, TenantSummary } from '../../application/tenant-service.js';
import { type TenantStatus } from '../../domain/tenant.js';
import type {
  TenantVerification,
  TenantVerificationStatus,
} from '../../domain/tenant-verification.js';

const CreateTenantBody = z.object({
  name: z.string().min(1).max(160),
  slug: z.string().min(1).max(63),
});

const RenameTenantBody = z.object({
  name: z.string().min(1).max(160),
});

interface TenantResponse {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: TenantStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface TenantVerificationResponse {
  readonly tenantId: string;
  readonly status: TenantVerificationStatus;
  readonly tenantStatus?: TenantStatus;
  readonly checkedAt: string;
}

function toTenantResponse(tenant: TenantSummary): TenantResponse {
  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    status: tenant.status,
    createdAt: tenant.createdAt.toISOString(),
    updatedAt: tenant.updatedAt.toISOString(),
  };
}

function toVerificationResponse(verification: TenantVerification): TenantVerificationResponse {
  return {
    tenantId: verification.tenantId,
    status: verification.status,
    checkedAt: verification.checkedAt.toISOString(),
    ...(verification.tenantStatus === undefined ? {} : { tenantStatus: verification.tenantStatus }),
  };
}

/**
 * HTTP adapter for the tenant context. It maps transport concerns (status
 * codes, JSON) onto application use cases and throws shared `AppError`s so the
 * composition root's error middleware produces RFC 9457 responses.
 *
 * Tenant ids are resolved by `authenticatedTenantId`; the route parameter is
 * only a corroborating value and can never widen the caller's scope. Every
 * mutating route is gated by an explicit permission.
 */
export function createTenantRouter(
  service: TenantService,
  guards: RequestAuthorizationGuards = permitAllGuards,
): Router {
  const router = Router();

  router.get('/status', (_request, response) => {
    response.status(200).json({
      module: 'tenant',
      status: 'loaded',
    });
  });

  router.post('/', guards.authorize(PERMISSIONS.tenantCreate), async (request, response) => {
    const input = CreateTenantBody.parse(request.body as unknown);
    const tenant = await service.create(input);

    response.status(201).location(`${request.baseUrl}/${tenant.id}`).json(toTenantResponse(tenant));
  });

  router.get('/:tenantId', guards.authorize(PERMISSIONS.tenantRead), async (request, response) => {
    const tenant = await service.get(authenticatedTenantId(request));
    response.status(200).json(toTenantResponse(tenant));
  });

  router.patch(
    '/:tenantId',
    guards.authorize(PERMISSIONS.tenantManage),
    async (request, response) => {
      const input = RenameTenantBody.parse(request.body as unknown);
      const tenant = await service.rename(authenticatedTenantId(request), input.name);
      response.status(200).json(toTenantResponse(tenant));
    },
  );

  router.get(
    '/:tenantId/verification',
    guards.authorize(PERMISSIONS.tenantRead),
    async (request, response) => {
      const verification = await service.verify(authenticatedTenantId(request));
      response.status(200).json(toVerificationResponse(verification));
    },
  );

  router.post(
    '/:tenantId/suspend',
    guards.authorize(PERMISSIONS.tenantSuspend),
    async (request, response) => {
      const tenant = await service.suspend(authenticatedTenantId(request));
      response.status(200).json(toTenantResponse(tenant));
    },
  );

  router.post(
    '/:tenantId/close',
    guards.authorize(PERMISSIONS.tenantClose),
    async (request, response) => {
      const tenant = await service.close(authenticatedTenantId(request));
      response.status(200).json(toTenantResponse(tenant));
    },
  );

  return router;
}
