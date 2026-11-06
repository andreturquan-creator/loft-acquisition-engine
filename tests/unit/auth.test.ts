import {
  constants as cryptoConstants,
  createHmac,
  generateKeyPairSync,
  sign as signPayload,
  type KeyObject,
  type JsonWebKey,
} from 'node:crypto';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import {
  HmacTokenVerifier,
  JwksKeyProvider,
  OidcTokenVerifier,
} from '../../src/interface/http/middleware/auth.js';
import { createAuthorizationGuards } from '../../src/interface/http/middleware/rbac.js';
import { AppError } from '../../src/shared/domain/app-error.js';
import {
  PERMISSIONS,
  permissionsForRole,
  type AuthenticatedPrincipal,
} from '../../src/shared/auth/principal.js';
import { authenticatedTenantId } from '../../src/shared/auth/tenant-request.js';
import type { Request } from 'express';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const OTHER_TENANT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const ISSUER = 'https://auth.example.com/';
const AUDIENCE = 'loft-acquisition-api';
const JWKS_URI = 'https://auth.example.com/.well-known/jwks.json';
const logger = pino({ level: 'silent' });

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

interface SigningKey {
  readonly privateKey: KeyObject;
  readonly jwk: JsonWebKey & { kid: string; alg: string; use: string };
}

function rsaKey(kid = 'rsa-1'): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
  return {
    privateKey,
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' },
  };
}

function ecKey(kid = 'ec-1'): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privateKey,
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'ES256', use: 'sig' },
  };
}

function claims(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  const now = Math.floor(new Date('2026-06-15T10:00:00.000Z').getTime() / 1_000);
  return {
    iss: ISSUER,
    aud: AUDIENCE,
    sub: USER_ID,
    tenant_id: TENANT_ID,
    role: 'owner',
    iat: now - 10,
    exp: now + 3_600,
    jti: 'token-1',
    ...overrides,
  };
}

function signRs256(key: SigningKey, payload: Record<string, unknown>, kid = key.jwk.kid): string {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const body = base64Url(JSON.stringify(payload));
  const signature = signPayload('RSA-SHA256', Buffer.from(`${header}.${body}`), key.privateKey);
  return `${header}.${body}.${signature.toString('base64url')}`;
}

function signEs256(key: SigningKey, payload: Record<string, unknown>, kid = key.jwk.kid): string {
  const header = base64Url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }));
  const body = base64Url(JSON.stringify(payload));
  const signature = signPayload('SHA256', Buffer.from(`${header}.${body}`), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${header}.${body}.${signature.toString('base64url')}`;
}

function psKey(kid = 'ps-1'): SigningKey {
  const base = rsaKey(kid);
  return { ...base, jwk: { ...base.jwk, alg: 'PS256' } };
}

function signPs256(key: SigningKey, payload: Record<string, unknown>, kid = key.jwk.kid): string {
  const header = base64Url(JSON.stringify({ alg: 'PS256', typ: 'JWT', kid }));
  const body = base64Url(JSON.stringify(payload));
  const signature = signPayload('RSA-SHA256', Buffer.from(`${header}.${body}`), {
    key: key.privateKey,
    padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
    saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
  });
  return `${header}.${body}.${signature.toString('base64url')}`;
}

function jwksResponse(keys: readonly JsonWebKey[]): Response {
  return new Response(JSON.stringify({ keys }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function verifier(
  fetchImpl: typeof globalThis.fetch,
  now: () => Date,
  options: Partial<{
    issuer: string;
    audience: string;
    jwksCacheTtlMs: number;
    clockToleranceSeconds: number;
  }> = {},
): OidcTokenVerifier {
  return new OidcTokenVerifier(
    {
      issuer: options.issuer ?? ISSUER,
      audience: options.audience ?? AUDIENCE,
      jwksUri: JWKS_URI,
      jwksCacheTtlMs: options.jwksCacheTtlMs ?? 600_000,
      clockToleranceSeconds: options.clockToleranceSeconds ?? 30,
    },
    logger,
    fetchImpl,
    now,
  );
}

describe('OIDC JWT verification', () => {
  it('verifies an RS256 token against the cached JWKS document', async () => {
    const key = rsaKey();
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      return Promise.resolve(jwksResponse([key.jwk]));
    }) as typeof globalThis.fetch;
    const now = (): Date => new Date('2026-06-15T10:00:00.000Z');
    const verifierUnderTest = verifier(fetchImpl, now);

    const verified = await verifierUnderTest.verify(signRs256(key, claims()));
    expect(verified).toMatchObject({
      userId: USER_ID,
      tenantId: TENANT_ID,
      role: 'owner',
      tokenId: 'token-1',
      issuer: ISSUER,
    });

    // A second verification uses the cached key set.
    await verifierUnderTest.verify(signRs256(key, claims()));
    expect(calls).toBe(1);
  });

  it('verifies an ES256 token (IEEE P1363 signature encoding)', async () => {
    const key = ecKey();
    const fetchImpl = (() => Promise.resolve(jwksResponse([key.jwk]))) as typeof globalThis.fetch;
    const verifierUnderTest = verifier(fetchImpl, () => new Date('2026-06-15T10:00:00.000Z'));

    const verified = await verifierUnderTest.verify(signEs256(key, claims({ role: 'admin' })));
    expect(verified.role).toBe('admin');
  });

  it('verifies a PS256 token (RSA-PSS padding)', async () => {
    const key = psKey();
    const fetchImpl = (() => Promise.resolve(jwksResponse([key.jwk]))) as typeof globalThis.fetch;
    const verifierUnderTest = verifier(fetchImpl, () => new Date('2026-06-15T10:00:00.000Z'));

    const verified = await verifierUnderTest.verify(signPs256(key, claims({ role: 'operator' })));
    expect(verified.role).toBe('operator');
  });

  it('rejects a tampered payload, a wrong key and an "alg: none" token', async () => {
    const key = rsaKey();
    const other = rsaKey('rsa-2');
    const fetchImpl = (() => Promise.resolve(jwksResponse([key.jwk]))) as typeof globalThis.fetch;
    const verifierUnderTest = verifier(fetchImpl, () => new Date('2026-06-15T10:00:00.000Z'));

    const token = signRs256(key, claims());
    const [header, , signature] = token.split('.') as [string, string, string];
    const tamperedPayload = base64Url(JSON.stringify(claims({ role: 'operator' })));
    await expect(
      verifierUnderTest.verify(`${header}.${tamperedPayload}.${signature}`),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_TOKEN' });

    await expect(verifierUnderTest.verify(signRs256(other, claims()))).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });

    const noneHeader = base64Url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
    const nonePayload = base64Url(JSON.stringify(claims()));
    await expect(verifierUnderTest.verify(`${noneHeader}.${nonePayload}.`)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('enforces issuer, audience, expiry and tenant/role claims', async () => {
    const key = rsaKey();
    const fetchImpl = (() => Promise.resolve(jwksResponse([key.jwk]))) as typeof globalThis.fetch;
    const verifierUnderTest = verifier(fetchImpl, () => new Date('2026-06-15T10:00:00.000Z'));

    await expect(
      verifierUnderTest.verify(signRs256(key, claims({ iss: 'https://evil.example/' }))),
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    await expect(
      verifierUnderTest.verify(signRs256(key, claims({ aud: 'another-api' }))),
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    await expect(
      verifierUnderTest.verify(signRs256(key, claims({ exp: 1 }))),
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    await expect(
      verifierUnderTest.verify(signRs256(key, claims({ tenant_id: 'not-a-uuid' }))),
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    await expect(
      verifierUnderTest.verify(signRs256(key, claims({ role: 'superuser' }))),
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it('refreshes the JWKS on an unknown kid and on cache expiry', async () => {
    const first = rsaKey('rsa-1');
    const second = rsaKey('rsa-2');
    let keys: readonly JsonWebKey[] = [first.jwk];
    let calls = 0;
    const fetchImpl = (() => {
      calls += 1;
      return Promise.resolve(jwksResponse(keys));
    }) as typeof globalThis.fetch;

    let now = new Date('2026-06-15T10:00:00.000Z');
    const verifierUnderTest = verifier(fetchImpl, () => now, { jwksCacheTtlMs: 600_000 });

    await verifierUnderTest.verify(signRs256(first, claims()));
    expect(calls).toBe(1);

    keys = [first.jwk, second.jwk];
    now = new Date(now.getTime() + 10_000);
    const rotated = await verifierUnderTest.verify(signRs256(second, claims()));
    expect(rotated.userId).toBe(USER_ID);
    expect(calls).toBe(2);

    now = new Date(now.getTime() + 700_000);
    await verifierUnderTest.verify(signRs256(second, claims()));
    expect(calls).toBe(3);
  });

  it('fails closed when the provider is unreachable and no keys are cached', async () => {
    const fetchImpl = (() => Promise.reject(new Error('network down'))) as typeof globalThis.fetch;
    const verifierUnderTest = verifier(fetchImpl, () => new Date('2026-06-15T10:00:00.000Z'));

    await expect(verifierUnderTest.verify(signRs256(rsaKey(), claims()))).rejects.toMatchObject({
      statusCode: 503,
      code: 'AUTH_PROVIDER_UNAVAILABLE',
    });
  });

  it('keeps serving from a stale key set when a refresh fails', async () => {
    const key = rsaKey();
    let fail = false;
    const fetchImpl = (() => {
      if (fail) {
        return Promise.reject(new Error('network down'));
      }
      return Promise.resolve(jwksResponse([key.jwk]));
    }) as typeof globalThis.fetch;

    let now = new Date('2026-06-15T10:00:00.000Z');
    const verifierUnderTest = verifier(fetchImpl, () => now, { jwksCacheTtlMs: 1_000 });
    await verifierUnderTest.verify(signRs256(key, claims()));

    fail = true;
    now = new Date(now.getTime() + 10_000);
    await expect(verifierUnderTest.verify(signRs256(key, claims()))).resolves.toMatchObject({
      tenantId: TENANT_ID,
    });
  });

  it('rejects a key too small or of the wrong type for the algorithm', async () => {
    const key = rsaKey();
    const provider = new JwksKeyProvider(JWKS_URI, 600_000, logger, () =>
      Promise.resolve(jwksResponse([key.jwk])),
    );

    await expect(provider.resolve({ alg: 'ES256', kid: 'rsa-1' })).rejects.toBeInstanceOf(AppError);
    await expect(provider.resolve({ alg: 'HS256', kid: 'rsa-1' })).rejects.toBeInstanceOf(AppError);
  });
});

describe('HMAC machine tokens', () => {
  const secret = 'machine-token-secret-that-is-long-enough';

  function signHs256(payload: Record<string, unknown>, overrideSecret = secret): string {
    const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = base64Url(JSON.stringify(payload));
    const signature = createHmac('sha256', overrideSecret).update(`${header}.${body}`).digest();
    return `${header}.${body}.${signature.toString('base64url')}`;
  }

  it('accepts a valid HS256 token and rejects a tampered signature or algorithm', async () => {
    const verifierUnderTest = new HmacTokenVerifier(
      secret,
      30,
      () => new Date('2026-06-15T10:00:00.000Z'),
    );

    const verified = await verifierUnderTest.verify(signHs256(claims()));
    expect(verified).toMatchObject({ userId: USER_ID, tenantId: TENANT_ID, role: 'owner' });

    await expect(
      verifierUnderTest.verify(signHs256(claims(), 'another-secret-that-is-long-enough')),
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });

    const rsHeader = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(JSON.stringify(claims()));
    await expect(
      new HmacTokenVerifier(secret, 30).verify(`${rsHeader}.${payload}.AAAA`),
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });
});

describe('authorization helpers', () => {
  it('grants least privilege per role', () => {
    expect(permissionsForRole('owner')).toContain(PERMISSIONS.tenantClose);
    expect(permissionsForRole('admin')).toContain(PERMISSIONS.billingManage);
    expect(permissionsForRole('admin')).not.toContain(PERMISSIONS.tenantClose);
    expect(permissionsForRole('operator')).not.toContain(PERMISSIONS.billingRead);
    expect(permissionsForRole('operator')).not.toContain(PERMISSIONS.aiManage);
    expect(permissionsForRole('operator')).toContain(PERMISSIONS.outreachDispatch);
  });

  it('rejects anonymous and under-privileged requests', () => {
    const guards = createAuthorizationGuards();
    const anonymous = { auth: undefined } as unknown as Request;
    expect(guards.allows(anonymous, PERMISSIONS.tenantRead)).toBe(false);

    const operator: AuthenticatedPrincipal = {
      userId: USER_ID,
      tenantId: TENANT_ID,
      role: 'operator',
      permissions: permissionsForRole('operator'),
      source: 'signed-token',
    };
    const request = { auth: operator } as unknown as Request;
    expect(guards.allows(request, PERMISSIONS.outreachRead)).toBe(true);
    expect(guards.allows(request, PERMISSIONS.billingRead)).toBe(false);

    let captured: unknown;
    const handler = guards.authorize(PERMISSIONS.billingRead);
    handler(
      request,
      {} as never,
      ((error?: unknown) => {
        captured = error;
      }) as never,
    );
    expect(captured).toBeInstanceOf(AppError);
    expect(captured).toMatchObject({ statusCode: 403, code: 'INSUFFICIENT_ROLE' });
  });

  it('resolves the tenant from the token and rejects a mismatched route parameter', () => {
    const principal: AuthenticatedPrincipal = {
      userId: USER_ID,
      tenantId: TENANT_ID,
      role: 'owner',
      permissions: permissionsForRole('owner'),
      source: 'signed-token',
    };

    const matching = { auth: principal, params: { tenantId: TENANT_ID } } as unknown as Request;
    expect(authenticatedTenantId(matching)).toBe(TENANT_ID);

    const mismatched = {
      auth: principal,
      params: { tenantId: OTHER_TENANT_ID },
    } as unknown as Request;
    expect(() => authenticatedTenantId(mismatched)).toThrow(
      expect.objectContaining({ statusCode: 403, code: 'TENANT_SCOPE_VIOLATION' }),
    );

    const malformed = { auth: principal, params: { tenantId: 'not-a-uuid' } } as unknown as Request;
    expect(() => authenticatedTenantId(malformed)).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'INVALID_TENANT_ID' }),
    );
  });
});
