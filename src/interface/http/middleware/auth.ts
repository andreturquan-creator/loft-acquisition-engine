import {
  constants as cryptoConstants,
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { AuthConfig } from '../../../config/env.js';
import {
  AppError,
  isRole,
  permissionsForRole,
  type AuthenticatedPrincipal,
  type MembershipVerifier,
  type Role,
} from '../../../shared/index.js';
import type { Logger } from '../../../shared/ports/logger.js';

/**
 * API gateway authentication.
 *
 * A request is authenticated exactly once, at the router boundary, and the
 * resulting principal is the only trusted source of tenant and user identity.
 * Downstream code never re-parses credentials and never authorizes from a route
 * parameter.
 *
 * Supported token profiles:
 * - asymmetric OIDC access/session tokens (RS/PS/ES) verified against a cached
 *   JWKS document, with `iss`, `aud`, `exp`, `nbf`, `sub`, `tenant_id` and role
 *   validation;
 * - HS256 machine tokens with a shared secret, for internal service-to-service
 *   calls and tests.
 *
 * `AUTH_MODE=development` synthesises a development principal confined to the
 * development tenant, and is rejected by configuration validation in production.
 */

const BEARER_PREFIX = 'bearer ';
const MAX_TOKEN_LENGTH = 8_192;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEVELOPMENT_TENANT_ID = '00000000-0000-4000-8000-000000000000';
const DEVELOPMENT_USER_ID = '00000000-0000-4000-8000-000000000001';

const RSA_ALGORITHMS = new Set(['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512']);
const EC_ALGORITHMS = new Set(['ES256', 'ES384']);
const SUPPORTED_ALGORITHMS = new Set([...RSA_ALGORITHMS, ...EC_ALGORITHMS]);

const ROLE_RANK: Readonly<Record<Role, number>> = {
  platform_admin: 4,
  owner: 3,
  admin: 2,
  operator: 1,
};

interface JwtHeader {
  readonly alg: string;
  readonly kid?: string;
  readonly typ?: string;
}

interface JwtClaims extends Readonly<Record<string, unknown>> {
  readonly iss?: unknown;
  readonly aud?: unknown;
  readonly sub?: unknown;
  readonly exp?: unknown;
  readonly nbf?: unknown;
  readonly iat?: unknown;
  readonly jti?: unknown;
  readonly tenant_id?: unknown;
  readonly tenantId?: unknown;
  readonly user_id?: unknown;
  readonly role?: unknown;
  readonly roles?: unknown;
}

export interface VerifiedToken {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: Role;
  readonly tokenId?: string;
  readonly expiresAt: Date;
  readonly issuer?: string;
}

export interface TokenVerifier {
  verify(token: string): Promise<VerifiedToken>;
}

interface JwkRecord extends JsonWebKey {
  readonly kid?: string;
  readonly use?: string;
  readonly alg?: string;
}

function invalidToken(_reason: string): AppError {
  // The reason is deliberately not returned: a caller must not learn whether
  // the signature, the key id or a claim failed.
  return new AppError('The bearer token is invalid or expired', {
    statusCode: 401,
    code: 'INVALID_TOKEN',
  });
}

function unauthorized(message: string): AppError {
  return new AppError(message, { statusCode: 401, code: 'UNAUTHORIZED' });
}

function decodeSegment<T>(segment: string): T | undefined {
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

function splitToken(token: string): {
  readonly header: JwtHeader;
  readonly claims: JwtClaims;
  readonly signingInput: string;
  readonly signature: Buffer;
} {
  if (token.length > MAX_TOKEN_LENGTH) {
    throw invalidToken('token-too-long');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw invalidToken('malformed-token');
  }

  const [encodedHeader, encodedClaims, encodedSignature] = parts as [string, string, string];
  const header = decodeSegment<JwtHeader>(encodedHeader);
  const claims = decodeSegment<JwtClaims>(encodedClaims);

  if (
    header === undefined ||
    claims === undefined ||
    typeof header.alg !== 'string' ||
    encodedSignature.length === 0
  ) {
    throw invalidToken('malformed-token');
  }

  return {
    header,
    claims,
    signingInput: `${encodedHeader}.${encodedClaims}`,
    signature: Buffer.from(encodedSignature, 'base64url'),
  };
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readAudience(value: unknown): readonly string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.filter((entry): entry is string => typeof entry === 'string');
  }
  return [];
}

function readNumericDate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function selectRole(claims: JwtClaims): Role | undefined {
  const candidates: string[] = [];
  const single = readString(claims.role);
  if (single !== undefined) {
    candidates.push(single);
  }
  if (Array.isArray(claims.roles)) {
    for (const entry of claims.roles) {
      if (typeof entry === 'string') {
        candidates.push(entry);
      }
    }
  }

  let selected: Role | undefined;
  for (const candidate of candidates) {
    if (!isRole(candidate)) {
      continue;
    }
    if (selected === undefined || ROLE_RANK[candidate] > ROLE_RANK[selected]) {
      selected = candidate;
    }
  }
  return selected;
}

interface ClaimsValidationOptions {
  readonly issuer?: string;
  readonly audience?: string;
  readonly clockToleranceSeconds: number;
  readonly now: Date;
}

function validateClaims(claims: JwtClaims, options: ClaimsValidationOptions): VerifiedToken {
  const nowSeconds = Math.floor(options.now.getTime() / 1_000);
  const tolerance = options.clockToleranceSeconds;

  if (options.issuer !== undefined && readString(claims.iss) !== options.issuer) {
    throw invalidToken('issuer-mismatch');
  }

  if (options.audience !== undefined && !readAudience(claims.aud).includes(options.audience)) {
    throw invalidToken('audience-mismatch');
  }

  const expiresAt = readNumericDate(claims.exp);
  if (expiresAt === undefined || nowSeconds > expiresAt + tolerance) {
    throw invalidToken('expired');
  }

  const notBefore = readNumericDate(claims.nbf);
  if (notBefore !== undefined && notBefore > nowSeconds + tolerance) {
    throw invalidToken('not-yet-valid');
  }

  const issuedAt = readNumericDate(claims.iat);
  if (issuedAt !== undefined && issuedAt > nowSeconds + tolerance) {
    throw invalidToken('issued-in-the-future');
  }

  const userId = readString(claims.user_id) ?? readString(claims.sub);
  if (userId === undefined || userId.length > 255) {
    throw invalidToken('missing-subject');
  }

  const tenantId = readString(claims.tenant_id) ?? readString(claims.tenantId);
  if (tenantId === undefined || !UUID_PATTERN.test(tenantId)) {
    throw invalidToken('missing-or-malformed-tenant');
  }

  const role = selectRole(claims);
  if (role === undefined) {
    throw invalidToken('missing-or-unknown-role');
  }

  const tokenId = readString(claims.jti);
  const issuer = readString(claims.iss);

  return {
    userId,
    tenantId,
    role,
    expiresAt: new Date(expiresAt * 1_000),
    ...(tokenId === undefined ? {} : { tokenId }),
    ...(issuer === undefined ? {} : { issuer }),
  };
}

function keyTypeForAlgorithm(algorithm: string): 'rsa' | 'ec' | undefined {
  if (RSA_ALGORITHMS.has(algorithm)) {
    return 'rsa';
  }
  if (EC_ALGORITHMS.has(algorithm)) {
    return 'ec';
  }
  return undefined;
}

function signatureMatches(
  algorithm: string,
  signingInput: string,
  key: KeyObject,
  signature: Buffer,
): boolean {
  const data = Buffer.from(signingInput, 'utf8');

  try {
    switch (algorithm) {
      case 'RS256':
        return verifySignature('RSA-SHA256', data, key, signature);
      case 'RS384':
        return verifySignature('RSA-SHA384', data, key, signature);
      case 'RS512':
        return verifySignature('RSA-SHA512', data, key, signature);
      case 'ES256':
        return verifySignature('SHA256', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
      case 'ES384':
        return verifySignature('SHA384', data, { key, dsaEncoding: 'ieee-p1363' }, signature);
      case 'PS256':
      case 'PS384':
      case 'PS512': {
        const digest =
          algorithm === 'PS256'
            ? 'RSA-SHA256'
            : algorithm === 'PS384'
              ? 'RSA-SHA384'
              : 'RSA-SHA512';
        return verifySignature(
          digest,
          data,
          {
            key,
            padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
            saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
          },
          signature,
        );
      }
      default:
        return false;
    }
  } catch {
    return false;
  }
}

interface CachedKey {
  readonly key: KeyObject;
  readonly kid?: string;
  readonly alg?: string;
  readonly type: 'rsa' | 'ec' | 'unknown';
}

/**
 * Cached JWKS key set.
 *
 * Keys are refreshed on TTL and, once, on an unknown `kid` so a routine key
 * rotation does not fail every request for the duration of the cache. A failed
 * refresh keeps the stale set rather than taking the API down.
 */
export class JwksKeyProvider {
  private keys: readonly CachedKey[] = [];
  private fetchedAt = 0;
  private lastForcedRefresh = 0;
  private refreshInFlight: Promise<void> | undefined;

  constructor(
    private readonly jwksUri: string,
    private readonly cacheTtlMs: number,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async resolve(header: JwtHeader): Promise<readonly KeyObject[]> {
    const type = keyTypeForAlgorithm(header.alg);
    if (type === undefined) {
      throw invalidToken('unsupported-algorithm');
    }

    if (this.keys.length === 0 || this.isStale()) {
      await this.refresh();
    }

    let matching = this.match(header, type);
    if (matching.length === 0) {
      const now = this.now().getTime();
      if (now - this.lastForcedRefresh > 5_000) {
        this.lastForcedRefresh = now;
        await this.refresh();
        matching = this.match(header, type);
      }
    }

    if (matching.length === 0) {
      throw invalidToken('signing-key-not-found');
    }
    return matching.map((candidate) => candidate.key);
  }

  private isStale(): boolean {
    return this.now().getTime() - this.fetchedAt > this.cacheTtlMs;
  }

  private match(header: JwtHeader, type: 'rsa' | 'ec'): readonly CachedKey[] {
    return this.keys.filter((candidate) => {
      if (candidate.type !== type) {
        return false;
      }
      if (candidate.alg !== undefined && candidate.alg !== header.alg) {
        return false;
      }
      if (header.kid !== undefined && candidate.kid !== header.kid) {
        return false;
      }
      return true;
    });
  }

  private async refresh(): Promise<void> {
    this.refreshInFlight ??= this.fetchKeys().finally(() => {
      this.refreshInFlight = undefined;
    });
    return this.refreshInFlight;
  }

  private async fetchKeys(): Promise<void> {
    try {
      const response = await this.fetchImpl(this.jwksUri, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });

      if (!response.ok) {
        throw new Error(`JWKS endpoint returned ${response.status}`);
      }

      const body = await response.text();
      if (body.length > 512_000) {
        throw new Error('JWKS document is too large');
      }

      const parsed: unknown = JSON.parse(body);
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('JWKS document is not an object');
      }

      const rawKeys = (parsed as { keys?: unknown }).keys;
      if (!Array.isArray(rawKeys)) {
        throw new Error('JWKS document has no keys array');
      }

      const keys: CachedKey[] = [];
      for (const raw of rawKeys) {
        if (typeof raw !== 'object' || raw === null) {
          continue;
        }
        const jwk = raw as JwkRecord;
        if (jwk.use !== undefined && jwk.use !== 'sig') {
          continue;
        }
        const type = jwk.kty === 'RSA' ? 'rsa' : jwk.kty === 'EC' ? 'ec' : 'unknown';
        if (type === 'unknown') {
          continue;
        }
        try {
          keys.push({
            key: createPublicKey({ key: jwk, format: 'jwk' }),
            type,
            ...(jwk.kid === undefined ? {} : { kid: jwk.kid }),
            ...(jwk.alg === undefined ? {} : { alg: jwk.alg }),
          });
        } catch {
          this.logger.warn({ kid: jwk.kid }, 'ignored an unusable JWKS signing key');
        }
      }

      if (keys.length === 0) {
        throw new Error('JWKS document contains no usable signing keys');
      }

      this.keys = keys;
      this.fetchedAt = this.now().getTime();
    } catch (error) {
      if (this.keys.length > 0) {
        this.logger.warn(
          { err: error },
          'JWKS refresh failed; continuing with the cached signing keys',
        );
        return;
      }
      this.logger.error({ err: error }, 'JWKS refresh failed and no keys are cached');
      throw new AppError('The authentication provider is unavailable', {
        statusCode: 503,
        code: 'AUTH_PROVIDER_UNAVAILABLE',
      });
    }
  }
}

export interface OidcVerifierOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly jwksUri: string;
  readonly jwksCacheTtlMs: number;
  readonly clockToleranceSeconds: number;
}

export class OidcTokenVerifier implements TokenVerifier {
  private readonly keys: JwksKeyProvider;
  private readonly options: OidcVerifierOptions;
  private readonly now: () => Date;

  constructor(
    options: OidcVerifierOptions,
    logger: Logger,
    fetchImpl?: typeof globalThis.fetch,
    now: () => Date = () => new Date(),
  ) {
    this.options = options;
    this.now = now;
    this.keys = new JwksKeyProvider(
      options.jwksUri,
      options.jwksCacheTtlMs,
      logger,
      fetchImpl ?? globalThis.fetch,
      now,
    );
  }

  async verify(token: string): Promise<VerifiedToken> {
    const { header, claims, signingInput, signature } = splitToken(token);
    if (!SUPPORTED_ALGORITHMS.has(header.alg)) {
      throw invalidToken('unsupported-algorithm');
    }

    const candidates = await this.keys.resolve(header);
    const valid = candidates.some((candidate) =>
      signatureMatches(header.alg, signingInput, candidate, signature),
    );
    if (!valid) {
      throw invalidToken('signature-mismatch');
    }

    return validateClaims(claims, {
      issuer: this.options.issuer,
      audience: this.options.audience,
      clockToleranceSeconds: this.options.clockToleranceSeconds,
      now: this.now(),
    });
  }
}

export class HmacTokenVerifier implements TokenVerifier {
  private readonly secret: Buffer;

  constructor(
    secret: string,
    private readonly clockToleranceSeconds: number,
    private readonly now: () => Date = () => new Date(),
    private readonly issuer?: string,
    private readonly audience?: string,
  ) {
    this.secret = Buffer.from(secret, 'utf8');
  }

  verify(token: string): Promise<VerifiedToken> {
    // Wrapped so synchronous signature/claim failures become a rejected
    // promise, which is the contract every `TokenVerifier` implementation
    // shares and what the middleware's `.catch` expects.
    return Promise.resolve().then(() => {
      const { header, claims, signingInput, signature } = splitToken(token);
      if (header.alg !== 'HS256') {
        throw invalidToken('unsupported-algorithm');
      }

      const expected = createHmac('sha256', this.secret).update(signingInput).digest();
      if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
        throw invalidToken('signature-mismatch');
      }

      return validateClaims(claims, {
        clockToleranceSeconds: this.clockToleranceSeconds,
        now: this.now(),
        ...(this.issuer === undefined ? {} : { issuer: this.issuer }),
        ...(this.audience === undefined ? {} : { audience: this.audience }),
      });
    });
  }
}

interface CachedMembership {
  readonly record: Awaited<ReturnType<MembershipVerifier['verify']>>;
  readonly expiresAt: number;
}

const MAX_MEMBERSHIP_CACHE_ENTRIES = 10_000;

class MembershipCache {
  private readonly entries = new Map<string, CachedMembership>();

  constructor(
    private readonly verifier: MembershipVerifier,
    private readonly ttlMs: number,
    private readonly now: () => Date,
  ) {}

  async verify(
    tenantId: string,
    userId: string,
  ): Promise<Awaited<ReturnType<MembershipVerifier['verify']>>> {
    if (this.ttlMs === 0) {
      return this.verifier.verify(tenantId, userId);
    }

    const key = `${tenantId}:${userId}`;
    const now = this.now().getTime();
    const cached = this.entries.get(key);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.record;
    }

    const record = await this.verifier.verify(tenantId, userId);

    // Bounded FIFO: a long-lived process must not accumulate an entry for every
    // user that has ever called the API. Expired entries are also dropped
    // opportunistically when the cache is full.
    if (this.entries.size >= MAX_MEMBERSHIP_CACHE_ENTRIES) {
      for (const [entryKey, entry] of this.entries) {
        if (entry.expiresAt <= now) {
          this.entries.delete(entryKey);
        }
      }
      if (this.entries.size >= MAX_MEMBERSHIP_CACHE_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) {
          this.entries.delete(oldest);
        }
      }
    }

    this.entries.set(key, { record, expiresAt: now + this.ttlMs });
    return record;
  }
}

export interface AuthenticationOptions {
  readonly config: AuthConfig;
  readonly logger: Logger;
  readonly membership?: MembershipVerifier;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => Date;
}

function bearerToken(request: Request): string | undefined {
  const header = request.header('authorization');
  if (header === undefined) {
    return undefined;
  }
  if (!header.toLowerCase().startsWith(BEARER_PREFIX)) {
    return undefined;
  }
  const token = header.slice(BEARER_PREFIX.length).trim();
  return token.length === 0 ? undefined : token;
}

function developmentPrincipal(): AuthenticatedPrincipal {
  return {
    userId: DEVELOPMENT_USER_ID,
    tenantId: DEVELOPMENT_TENANT_ID,
    role: 'owner',
    permissions: permissionsForRole('owner'),
    source: 'development',
  };
}

/**
 * Routes that must work before a tenant session exists:
 * unauthenticated webhooks (they authenticate with provider signatures) and
 * dependency-free module probes.
 */
export function isPublicApiRoute(path: string, method = 'GET'): boolean {
  if (method === 'OPTIONS') {
    return true;
  }
  if (path === '/' || /^\/[a-z-]+\/status$/.test(path)) {
    return true;
  }
  return (
    path === '/billing/webhook' ||
    path === '/discovery/webhook/facebook' ||
    path === '/discovery/public/leads' ||
    /^\/discovery\/public\/campaigns\/[^/]+$/.test(path) ||
    /^\/discovery\/public\/clients\/[^/]+$/.test(path) ||
    /^\/outreach\/webhooks\/[^/]+$/.test(path)
  );
}

export function createAuthenticationMiddleware(options: AuthenticationOptions): RequestHandler {
  const { config } = options;
  const now = options.now ?? (() => new Date());
  const membership =
    config.membershipRequired && options.membership !== undefined
      ? new MembershipCache(options.membership, config.membershipCacheTtlMs, now)
      : undefined;

  const verifier: TokenVerifier | undefined =
    config.mode === 'oidc'
      ? new OidcTokenVerifier(
          {
            issuer: config.issuer ?? '',
            audience: config.audience ?? '',
            jwksUri: config.jwksUri ?? '',
            jwksCacheTtlMs: config.jwksCacheTtlMs,
            clockToleranceSeconds: config.clockToleranceSeconds,
          },
          options.logger,
          options.fetch,
          now,
        )
      : config.mode === 'hmac' && config.hmacSecret !== undefined
        ? new HmacTokenVerifier(
            config.hmacSecret,
            config.clockToleranceSeconds,
            now,
            config.issuer,
            config.audience,
          )
        : undefined;

  if (config.mode !== 'development' && verifier === undefined) {
    throw new Error(`AUTH_MODE "${config.mode}" is not fully configured`);
  }

  return (request: Request, response: Response, next: NextFunction): void => {
    if (isPublicApiRoute(request.path, request.method)) {
      next();
      return;
    }

    if (config.mode === 'development') {
      // Local development only. The principal is always the fixed development
      // tenant, so the request cannot reach any other tenant even though RBAC
      // grants it every permission; `authenticatedTenantId` enforces the scope.
      request.auth = developmentPrincipal();
      next();
      return;
    }

    if (verifier === undefined) {
      // Unreachable: the factory throws when a non-development mode has no
      // verifier. Fail closed rather than fall through to a development
      // principal if that invariant is ever broken.
      response.setHeader('www-authenticate', 'Bearer realm="api"');
      next(unauthorized('Authentication is not configured'));
      return;
    }

    const token = bearerToken(request);
    if (token === undefined) {
      response.setHeader('www-authenticate', 'Bearer realm="api"');
      next(unauthorized('A bearer token is required'));
      return;
    }

    void verifier
      .verify(token)
      .then(async (verified) => {
        const tokenPermissions = permissionsForRole(verified.role);
        let principal: AuthenticatedPrincipal = {
          userId: verified.userId,
          tenantId: verified.tenantId,
          role: verified.role,
          permissions: tokenPermissions,
          source: 'signed-token',
          ...(verified.tokenId === undefined ? {} : { tokenId: verified.tokenId }),
          expiresAt: verified.expiresAt,
          ...(verified.issuer === undefined ? {} : { issuer: verified.issuer }),
        };

        if (membership !== undefined) {
          let record: Awaited<ReturnType<MembershipVerifier['verify']>>;
          try {
            record = await membership.verify(verified.tenantId, verified.userId);
          } catch (error) {
            options.logger.error({ err: error }, 'tenant membership check failed');
            next(
              new AppError('The authentication provider is unavailable', {
                statusCode: 503,
                code: 'AUTH_PROVIDER_UNAVAILABLE',
              }),
            );
            return;
          }
          if (record === undefined) {
            next(
              new AppError('The authenticated user is not a member of this tenant', {
                statusCode: 403,
                code: 'TENANT_ACCESS_DENIED',
              }),
            );
            return;
          }
          if (record.userStatus !== 'active') {
            next(
              new AppError('The authenticated user is not active', {
                statusCode: 403,
                code: 'USER_INACTIVE',
              }),
            );
            return;
          }
          if (record.role !== verified.role) {
            options.logger.debug(
              {
                userId: verified.userId,
                tenantId: verified.tenantId,
                tokenRole: verified.role,
                membershipRole: record.role,
              },
              'token role differs from persisted membership; persisted role wins',
            );
          }
          principal = {
            ...principal,
            role: record.role,
            permissions: permissionsForRole(record.role),
          };
        }

        request.auth = principal;
        next();
      })
      .catch((error: unknown) => {
        if (error instanceof AppError && error.statusCode === 503) {
          next(error);
          return;
        }
        options.logger.debug(
          { err: error instanceof Error ? error.message : 'unknown' },
          'bearer token rejected',
        );
        response.setHeader('www-authenticate', 'Bearer realm="api", error="invalid_token"');
        next(error instanceof AppError ? error : invalidToken('verification-failed'));
      });
  };
}
