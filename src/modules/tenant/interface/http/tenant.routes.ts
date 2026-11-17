import { Router } from 'express';
import { z } from 'zod';
import {
  AppError,
  PERMISSIONS,
  authenticatedTenantId,
  permitAllGuards,
  type RequestAuthorizationGuards,
} from '../../../../shared/index.js';
import {
  ASSIGNABLE_MEMBER_ROLES,
  type ClientAccountSummary,
  type MemberSummary,
  type TenantService,
  type TenantSummary,
} from '../../application/tenant-service.js';
import { type TenantStatus } from '../../domain/tenant.js';
import type {
  TenantVerification,
  TenantVerificationStatus,
} from '../../domain/tenant-verification.js';

const EmailSchema = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'must be a valid email address');

const CreateTenantBody = z
  .object({
    name: z.string().min(1).max(160),
    slug: z.string().min(1).max(63),
    ownerEmail: EmailSchema.optional(),
    ownerName: z.string().min(1).max(160).optional(),
  })
  .strict();

const RenameTenantBody = z
  .object({
    name: z.string().min(1).max(160),
  })
  .strict();

const AddMemberBody = z
  .object({
    email: EmailSchema,
    displayName: z.string().min(1).max(160).optional(),
    role: z.enum(ASSIGNABLE_MEMBER_ROLES),
  })
  .strict();

const ListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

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

function toClientAccountResponse(account: ClientAccountSummary): Record<string, unknown> {
  return {
    ...toTenantResponse(account),
    ownerUserId: account.ownerUserId,
    ownerEmail: account.ownerEmail,
  };
}

function toMemberResponse(member: MemberSummary): Record<string, unknown> {
  return {
    tenantId: member.tenantId,
    userId: member.userId,
    email: member.email,
    displayName: member.displayName,
    role: member.role,
    userStatus: member.userStatus,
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

  router.get('/', guards.authorize(PERMISSIONS.tenantList), async (request, response) => {
    const query = ListQuery.parse(request.query);
    const tenants = await service.list(query.limit);
    response.status(200).json({ tenants: tenants.map(toTenantResponse) });
  });

  router.post('/', guards.authorize(PERMISSIONS.tenantCreate), async (request, response) => {
    const input = CreateTenantBody.parse(request.body as unknown);

    if (input.ownerName !== undefined && input.ownerEmail === undefined) {
      throw new AppError('ownerEmail is required when ownerName is supplied', {
        statusCode: 400,
        code: 'INVALID_CLIENT_ACCOUNT',
        details: { field: 'ownerEmail' },
      });
    }

    if (input.ownerEmail !== undefined) {
      const account = await service.createClientAccount({
        name: input.name,
        slug: input.slug,
        ownerEmail: input.ownerEmail,
        ...(input.ownerName === undefined ? {} : { ownerName: input.ownerName }),
        ...(request.auth === undefined ? {} : { actorUserId: request.auth.userId }),
      });

      response
        .status(201)
        .location(`${request.baseUrl}/${account.id}`)
        .json(toClientAccountResponse(account));
      return;
    }

    const tenant = await service.create({ name: input.name, slug: input.slug });
    response.status(201).location(`${request.baseUrl}/${tenant.id}`).json(toTenantResponse(tenant));
  });

  router.get('/:tenantId', guards.authorize(PERMISSIONS.tenantRead), async (request, response) => {
    const tenant = await service.get(authenticatedTenantId(request));
    response.status(200).json(toTenantResponse(tenant));
  });

  router.post(
    '/:tenantId/members',
    guards.authorize(PERMISSIONS.tenantManage),
    async (request, response) => {
      const tenantId = authenticatedTenantId(request);
      const principal = request.auth;
      if (principal === undefined) {
        throw AppError.unauthorized('A tenant context is required');
      }
      const input = AddMemberBody.parse(request.body as unknown);
      const member = await service.addMember(tenantId, {
        email: input.email,
        role: input.role,
        actorRole: principal.role,
        actorUserId: principal.userId,
        ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
      });

      response
        .status(201)
        .location(`${request.baseUrl}/${tenantId}/members/${member.userId}`)
        .json(toMemberResponse(member));
    },
  );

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
