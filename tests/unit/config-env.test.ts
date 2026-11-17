import { describe, expect, it } from 'vitest';
import { ConfigurationError, loadConfig } from '../../src/config/env.js';

const BASE_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  // AUTH_MODE is mandatory: there is no implicit insecure default.
  AUTH_MODE: 'development',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/loft_acquisition_test',
};

/**
 * Production is fail-closed on authentication: a deployment must name its OIDC
 * issuer, audience and JWKS endpoint. These fixtures use a realistic HTTPS
 * issuer so the integration-specific assertions below stay focused.
 */
const PRODUCTION_AUTH = {
  // Production must name a real authentication mode; the development principal
  // is rejected there.
  AUTH_MODE: 'oidc',
  AUTH_ISSUER: 'https://auth.example.com/',
  AUTH_AUDIENCE: 'loft-acquisition-api',
  AUTH_JWKS_URI: 'https://auth.example.com/.well-known/jwks.json',
} as const;

describe('loadConfig', () => {
  it('applies safe development defaults', () => {
    const config = loadConfig(BASE_ENV);

    expect(config.server.port).toBe(3000);
    expect(config.server.apiPrefix).toBe('/api/v1');
    expect(config.http.corsOrigins).toEqual([]);
    expect(config.http.bodyLimit).toBe('1mb');
    expect(config.modules.enabled).toEqual([
      'tenant',
      'billing',
      'discovery',
      'ai-engine',
      'outreach',
      'crm',
    ]);
    expect(config.integrations.deepseek.apiKey).toBeUndefined();
    expect(config.integrations.stripe.secretKey).toBeUndefined();
    expect(config.integrations.facebook).toMatchObject({
      graphBaseUrl: 'https://graph.facebook.com',
      apiVersion: 'v21.0',
      timeoutMs: 15_000,
    });
    expect(config.integrations.facebook.appId).toBeUndefined();
    expect(config.integrations.facebook.tokenEncryptionKey).toBeUndefined();
  });

  it('normalizes CSV configuration and canonicalizes module order', () => {
    const config = loadConfig({
      ...BASE_ENV,
      PORT: '8080',
      MODULES_ENABLED: 'outreach, tenant, discovery, ai-engine',
      CORS_ORIGINS: 'https://app.example.com,http://localhost:5173',
      DATABASE_SSL: 'true',
      RATE_LIMIT_MAX: '120',
    });

    expect(config.server.port).toBe(8080);
    expect(config.database.ssl).toBe(true);
    expect(config.http.rateLimitMax).toBe(120);
    expect(config.http.corsOrigins).toEqual(['https://app.example.com', 'http://localhost:5173']);
    expect(config.modules.enabled).toEqual(['tenant', 'discovery', 'ai-engine', 'outreach']);
  });

  it('rejects duplicate and unknown module names', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'tenant,tenant',
      }),
    ).toThrow(ConfigurationError);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'tenant,analytics',
      }),
    ).toThrow(/unknown module/);
  });

  it('rejects invalid database URLs and CORS origins', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        DATABASE_URL: 'mysql://localhost/database',
      }),
    ).toThrow(/DATABASE_URL/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        CORS_ORIGINS: 'https://app.example.com/path',
      }),
    ).toThrow(/CORS_ORIGINS/);
  });

  it('fails closed in production when enabled integrations are not configured', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        MODULES_ENABLED: 'tenant,billing,discovery,ai-engine',
      }),
    ).toThrow(ConfigurationError);

    try {
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        MODULES_ENABLED: 'tenant,billing,discovery,ai-engine',
      });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const issues = (error as ConfigurationError).issues.join('\n');
      expect(issues).toContain('STRIPE_SECRET_KEY');
      expect(issues).toContain('STRIPE_WEBHOOK_SECRET');
      expect(issues).toContain('STRIPE_CHECKOUT_SUCCESS_URL');
      expect(issues).toContain('STRIPE_CHECKOUT_CANCEL_URL');
      expect(issues).toContain('FACEBOOK_APP_ID');
      expect(issues).toContain('FACEBOOK_APP_SECRET');
      expect(issues).toContain('FACEBOOK_WEBHOOK_VERIFY_TOKEN');
      expect(issues).toContain('FACEBOOK_TOKEN_ENCRYPTION_KEY');
    }
  });

  it('rejects non-http checkout redirect URLs', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        STRIPE_CHECKOUT_SUCCESS_URL: 'ftp://files.example.com/success',
      }),
    ).toThrow(/must use http or https/);
  });

  it('requires the tenant module when billing is enabled', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'billing',
      }),
    ).toThrow(/billing requires tenant/);
  });

  it('requires the tenant module when discovery is enabled', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'discovery',
      }),
    ).toThrow(/discovery requires tenant/);
  });

  it('accepts a fully configured production billing integration', () => {
    const config = loadConfig({
      ...BASE_ENV,
      NODE_ENV: 'production',
      ...PRODUCTION_AUTH,
      MODULES_ENABLED: 'tenant,billing',
      STRIPE_SECRET_KEY: 'sk_test_123',
      STRIPE_WEBHOOK_SECRET: 'whsec_test_123',
      STRIPE_CHECKOUT_SUCCESS_URL: 'https://app.example.com/billing/success',
      STRIPE_CHECKOUT_CANCEL_URL: 'https://app.example.com/billing/cancel',
    });

    expect(config.integrations.stripe).toMatchObject({
      secretKey: 'sk_test_123',
      webhookSecret: 'whsec_test_123',
      checkoutSuccessUrl: 'https://app.example.com/billing/success',
      checkoutCancelUrl: 'https://app.example.com/billing/cancel',
    });
  });

  it('allows production startup when no external integrations are enabled', () => {
    const config = loadConfig({
      ...BASE_ENV,
      NODE_ENV: 'production',
      ...PRODUCTION_AUTH,
      MODULES_ENABLED: 'tenant',
    });

    expect(config.isProduction).toBe(true);
    expect(config.modules.enabled).toEqual(['tenant']);
  });

  it('requires discovery and tenant when ai-engine is enabled', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'tenant,ai-engine',
      }),
    ).toThrow(/ai-engine requires discovery/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'discovery,ai-engine',
      }),
    ).toThrow(/ai-engine requires tenant/);
  });

  it('allows the deterministic ai-engine in production without a DeepSeek key', () => {
    const tokenEncryptionKey = Buffer.alloc(32, 2).toString('base64');
    const config = loadConfig({
      ...BASE_ENV,
      NODE_ENV: 'production',
      ...PRODUCTION_AUTH,
      MODULES_ENABLED: 'tenant,discovery,ai-engine',
      FACEBOOK_APP_ID: 'app-123',
      FACEBOOK_APP_SECRET: 'app-secret',
      FACEBOOK_WEBHOOK_VERIFY_TOKEN: 'verify-token',
      FACEBOOK_TOKEN_ENCRYPTION_KEY: tokenEncryptionKey,
    });

    expect(config.integrations.deepseek.apiKey).toBeUndefined();
    expect(config.modules.enabled).toEqual(['tenant', 'discovery', 'ai-engine']);
  });

  it('treats empty secret placeholders as unset', () => {
    const config = loadConfig({
      ...BASE_ENV,
      DEEPSEEK_API_KEY: '',
      STRIPE_SECRET_KEY: '   ',
      STRIPE_WEBHOOK_SECRET: '',
    });

    expect(config.integrations.deepseek.apiKey).toBeUndefined();
    expect(config.integrations.stripe.secretKey).toBeUndefined();
    expect(config.integrations.stripe.webhookSecret).toBeUndefined();
  });

  it('fails closed in production when discovery has no Facebook configuration', () => {
    try {
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        MODULES_ENABLED: 'tenant,discovery',
      });
      throw new Error('Expected production discovery configuration to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const issues = (error as ConfigurationError).issues.join('\n');
      expect(issues).toContain('FACEBOOK_APP_ID');
      expect(issues).toContain('FACEBOOK_APP_SECRET');
      expect(issues).toContain('FACEBOOK_WEBHOOK_VERIFY_TOKEN');
      expect(issues).toContain('FACEBOOK_TOKEN_ENCRYPTION_KEY');
    }
  });

  it('accepts a fully configured production discovery integration', () => {
    const tokenEncryptionKey = Buffer.alloc(32, 1).toString('base64');
    const config = loadConfig({
      ...BASE_ENV,
      NODE_ENV: 'production',
      ...PRODUCTION_AUTH,
      MODULES_ENABLED: 'tenant,discovery',
      FACEBOOK_APP_ID: 'app-123',
      FACEBOOK_APP_SECRET: 'app-secret',
      FACEBOOK_WEBHOOK_VERIFY_TOKEN: 'verify-token',
      FACEBOOK_TOKEN_ENCRYPTION_KEY: tokenEncryptionKey,
    });

    expect(config.integrations.facebook).toMatchObject({
      appId: 'app-123',
      appSecret: 'app-secret',
      webhookVerifyToken: 'verify-token',
      tokenEncryptionKey,
    });
  });

  it('rejects a Facebook token encryption key that is not 32 bytes', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        FACEBOOK_TOKEN_ENCRYPTION_KEY: 'not-a-valid-key',
      }),
    ).toThrow(/FACEBOOK_TOKEN_ENCRYPTION_KEY/);
  });
});

describe('outreach configuration', () => {
  const facebookProduction = {
    FACEBOOK_APP_ID: 'app-123',
    FACEBOOK_APP_SECRET: 'app-secret',
    FACEBOOK_WEBHOOK_VERIFY_TOKEN: 'verify-token',
    FACEBOOK_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
  } as const;

  it('applies safe outreach defaults without enabling any provider credential', () => {
    const config = loadConfig(BASE_ENV);

    expect(config.integrations.outreach.channels).toEqual(['email']);
    expect(config.integrations.outreach.quietHours).toEqual({
      startMinute: 20 * 60,
      endMinute: 8 * 60,
      timeZone: 'Europe/London',
    });
    expect(config.integrations.outreach.dispatch).toEqual({
      intervalMs: 1000,
      batchSize: 25,
      leaseMs: 60_000,
      maxAttempts: 5,
      baseRetryDelayMs: 30_000,
      maxRetryDelayMs: 3_600_000,
    });
    expect(config.integrations.outreach.dailyLimit).toBe(50);
    expect(config.integrations.outreach.email.fromName).toBe('Loft Conversions');
    expect(config.integrations.outreach.email.apiKey).toBeUndefined();
    expect(config.integrations.outreach.sms.accountSid).toBeUndefined();
  });

  it('rejects unknown channels, duplicate channels and invalid time zones', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        OUTREACH_CHANNELS: 'email,pigeon',
      }),
    ).toThrow(/unknown outreach channel/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        OUTREACH_CHANNELS: 'email,email',
      }),
    ).toThrow(/must not contain duplicates/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        OUTREACH_TIME_ZONE: 'Mars/Olympus',
      }),
    ).toThrow(/OUTREACH_TIME_ZONE/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        OUTREACH_QUIET_HOURS_START: '25:00',
      }),
    ).toThrow(/OUTREACH_QUIET_HOURS_START/);
  });

  it('requires tenant and discovery when outreach is enabled', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'outreach,discovery',
      }),
    ).toThrow(/outreach requires tenant/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        MODULES_ENABLED: 'tenant,outreach',
      }),
    ).toThrow(/outreach requires discovery/);
  });

  it('fails closed in production when the email channel has no credentials', () => {
    try {
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        MODULES_ENABLED: 'tenant,discovery,outreach',
        ...facebookProduction,
      });
      throw new Error('Expected production outreach configuration to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const issues = (error as ConfigurationError).issues.join('\n');
      expect(issues).toContain('SENDGRID_API_KEY');
      expect(issues).toContain('OUTREACH_EMAIL_FROM_ADDRESS');
      expect(issues).toContain('SENDGRID_WEBHOOK_VERIFICATION_KEY');
    }
  });

  it('accepts a fully configured production outreach integration', () => {
    const config = loadConfig({
      ...BASE_ENV,
      NODE_ENV: 'production',
      ...PRODUCTION_AUTH,
      MODULES_ENABLED: 'tenant,discovery,outreach',
      ...facebookProduction,
      SENDGRID_API_KEY: 'SG.test-key',
      SENDGRID_WEBHOOK_VERIFICATION_KEY: 'base64-public-key',
      OUTREACH_EMAIL_FROM_ADDRESS: 'hello@lofts.example.com',
      OUTREACH_EMAIL_FROM_NAME: 'Acme Lofts',
      OUTREACH_SENDER_NAME: 'Acme Lofts',
      OUTREACH_CHANNELS: 'email,sms',
      TWILIO_ACCOUNT_SID: `AC${'a'.repeat(32)}`,
      TWILIO_AUTH_TOKEN: 'twilio-token',
      TWILIO_FROM_NUMBER: '+447700900123',
    });

    expect(config.integrations.outreach).toMatchObject({
      channels: ['email', 'sms'],
      senderName: 'Acme Lofts',
    });
    expect(config.integrations.outreach.email).toMatchObject({
      apiKey: 'SG.test-key',
      fromAddress: 'hello@lofts.example.com',
      fromName: 'Acme Lofts',
      webhookVerificationKey: 'base64-public-key',
    });
    expect(config.integrations.outreach.sms).toMatchObject({
      accountSid: `AC${'a'.repeat(32)}`,
      authToken: 'twilio-token',
      fromNumber: '+447700900123',
    });
  });

  it('requires WhatsApp credentials when the channel is enabled', () => {
    try {
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        MODULES_ENABLED: 'tenant,discovery,outreach',
        OUTREACH_CHANNELS: 'whatsapp',
        ...facebookProduction,
      });
      throw new Error('Expected production WhatsApp configuration to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const issues = (error as ConfigurationError).issues.join('\n');
      expect(issues).toContain('WHATSAPP_PHONE_NUMBER_ID');
      expect(issues).toContain('WHATSAPP_ACCESS_TOKEN');
      expect(issues).toContain('WHATSAPP_APP_SECRET');
      expect(issues).toContain('WHATSAPP_VERIFY_TOKEN');
    }
  });
});

describe('authentication configuration', () => {
  it('requires an explicit mode and fails closed in production', () => {
    expect(loadConfig(BASE_ENV).auth.mode).toBe('development');

    // No implicit default: omitting AUTH_MODE is a configuration error, not a
    // silent fallback to an unauthenticated development principal.
    expect(() => loadConfig({ ...BASE_ENV, AUTH_MODE: undefined })).toThrow(
      /AUTH_MODE must be set explicitly/,
    );

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        AUTH_MODE: 'disabled',
      }),
    ).toThrow(/must not be "development"/);

    expect(() =>
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        AUTH_MODE: 'development',
      }),
    ).toThrow(/must not be "development"/);
  });

  it('treats the deprecated "disabled" alias as development outside production', () => {
    expect(loadConfig({ ...BASE_ENV, AUTH_MODE: 'disabled' }).auth.mode).toBe('development');
  });

  it('requires issuer, audience and JWKS for OIDC', () => {
    try {
      loadConfig({
        ...BASE_ENV,
        ...PRODUCTION_AUTH,
        AUTH_MODE: 'oidc',
        AUTH_ISSUER: '',
        AUTH_AUDIENCE: '',
        AUTH_JWKS_URI: '',
      });
      throw new Error('Expected incomplete OIDC configuration to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      const issues = (error as ConfigurationError).issues.join('\n');
      expect(issues).toContain('AUTH_ISSUER');
      expect(issues).toContain('AUTH_AUDIENCE');
      expect(issues).toContain('AUTH_JWKS_URI');
    }
  });

  it('requires an HTTPS JWKS endpoint in production', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        AUTH_MODE: 'oidc',
        AUTH_ISSUER: 'https://auth.example.com/',
        AUTH_AUDIENCE: 'loft-acquisition-api',
        AUTH_JWKS_URI: 'http://auth.example.com/jwks.json',
      }),
    ).toThrow(/AUTH_JWKS_URI must use https in production/);
  });

  it('requires a strong shared secret for HMAC mode', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        AUTH_MODE: 'hmac',
        AUTH_HMAC_SECRET: 'too-short',
      }),
    ).toThrow(/AUTH_HMAC_SECRET must be at least 32 characters/);

    const config = loadConfig({
      ...BASE_ENV,
      AUTH_MODE: 'hmac',
      AUTH_HMAC_SECRET: 'x'.repeat(48),
    });

    expect(config.auth).toMatchObject({
      mode: 'hmac',
      hmacSecret: 'x'.repeat(48),
      membershipRequired: true,
    });
  });

  it('requires membership enforcement in production', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        AUTH_MODE: 'oidc',
        AUTH_REQUIRE_MEMBERSHIP: 'false',
      }),
    ).toThrow(/AUTH_REQUIRE_MEMBERSHIP must be true in production/);
  });

  it('rejects a signing secret when OIDC is configured', () => {
    expect(() =>
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        ...PRODUCTION_AUTH,
        AUTH_MODE: 'oidc',
        AUTH_HMAC_SECRET: 'x'.repeat(48),
      }),
    ).toThrow(/AUTH_HMAC_SECRET is only valid/);
  });
});
