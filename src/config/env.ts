import { z } from 'zod';
import { MODULE_NAMES, MODULE_ORDER, type ModuleName } from '../shared/contracts/module-name.js';

export type NodeEnvironment = 'development' | 'test' | 'production';
export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

/**
 * Authentication posture for the HTTP gateway.
 *
 * - `oidc` verifies asymmetric JWTs against a cached JWKS document.
 * - `hmac` verifies HS256 tokens with a shared secret (internal services and
 *   tests); it is rejected in production unless explicitly configured.
 * - `development` synthesises a fixed development principal. It is scoped to
 *   the development tenant, never widens tenant access, and is rejected in
 *   production.
 *
 * `AUTH_MODE` has **no implicit default**. A deployment that forgets to set it
 * fails to start rather than silently authenticating every caller. The legacy
 * name `disabled` is accepted as a deprecated alias so existing local `.env`
 * files keep working.
 */
export type AuthMode = 'oidc' | 'hmac' | 'development';

/** Raw `AUTH_MODE` values accepted from the environment, including the alias. */
export const AUTH_MODE_VALUES = ['oidc', 'hmac', 'development', 'disabled'] as const;

/**
 * Maps a raw environment value onto the effective authentication mode.
 *
 * Returns `undefined` when the value is unset so callers can fail closed with a
 * configuration error instead of falling back to an insecure mode.
 */
export function normalizeAuthMode(value: string | undefined): AuthMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === 'disabled') {
    return 'development';
  }
  return value === 'oidc' || value === 'hmac' || value === 'development' ? value : undefined;
}

export interface AuthConfig {
  readonly mode: AuthMode;
  readonly issuer?: string;
  readonly audience?: string;
  readonly jwksUri?: string;
  readonly hmacSecret?: string;
  readonly jwksCacheTtlMs: number;
  readonly clockToleranceSeconds: number;
  /**
   * When true, the token's tenant/user pair is checked against
   * `tenant.memberships` and the persisted role wins. Production requires it.
   */
  readonly membershipRequired: boolean;
  readonly membershipCacheTtlMs: number;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnvironment;
  readonly isProduction: boolean;
  readonly server: {
    readonly host: string;
    readonly port: number;
    readonly apiPrefix: string;
    readonly trustProxy: boolean;
    readonly requestTimeoutMs: number;
    readonly shutdownTimeoutMs: number;
  };
  readonly database: {
    readonly url: string;
    readonly ssl: boolean;
    readonly poolMax: number;
    readonly connectionTimeoutMs: number;
    readonly statementTimeoutMs: number;
  };
  readonly http: {
    readonly corsOrigins: readonly string[];
    readonly bodyLimit: string;
    readonly rateLimitWindowMs: number;
    readonly rateLimitMax: number;
  };
  readonly logging: {
    readonly level: LogLevel;
  };
  readonly privacy: {
    /** Optional pepper for pseudonymising first-party enquiry IPs. */
    readonly intakeHashSalt?: string;
    /** Months a first-party enquiry is retained before redaction. */
    readonly leadRetentionMonths: number;
  };
  readonly modules: {
    readonly enabled: readonly ModuleName[];
  };
  readonly auth: AuthConfig;
  readonly integrations: {
    readonly deepseek: {
      readonly apiKey?: string;
      readonly baseUrl: string;
      readonly model: string;
      readonly timeoutMs: number;
    };
    readonly stripe: {
      readonly secretKey?: string;
      readonly webhookSecret?: string;
      readonly checkoutSuccessUrl?: string;
      readonly checkoutCancelUrl?: string;
    };
    readonly facebook: {
      readonly appId?: string;
      readonly appSecret?: string;
      readonly webhookVerifyToken?: string;
      readonly graphBaseUrl: string;
      readonly apiVersion: string;
      readonly timeoutMs: number;
      readonly tokenEncryptionKey?: string;
    };
    readonly outreach: {
      readonly channels: readonly ('email' | 'sms' | 'whatsapp')[];
      readonly senderName: string;
      readonly email: {
        readonly apiKey?: string;
        readonly fromAddress?: string;
        readonly fromName: string;
        readonly webhookVerificationKey?: string;
        readonly baseUrl: string;
        readonly timeoutMs: number;
      };
      readonly sms: {
        readonly accountSid?: string;
        readonly authToken?: string;
        readonly fromNumber?: string;
        readonly baseUrl: string;
        readonly timeoutMs: number;
      };
      readonly whatsapp: {
        readonly phoneNumberId?: string;
        readonly accessToken?: string;
        readonly appSecret?: string;
        readonly verifyToken?: string;
        readonly baseUrl: string;
        readonly apiVersion: string;
        readonly timeoutMs: number;
      };
      readonly quietHours: {
        readonly startMinute: number;
        readonly endMinute: number;
        readonly timeZone: string;
      };
      readonly dailyLimit: number;
      readonly dispatch: {
        readonly intervalMs: number;
        readonly batchSize: number;
        readonly leaseMs: number;
        readonly maxAttempts: number;
        readonly baseRetryDelayMs: number;
        readonly maxRetryDelayMs: number;
      };
    };
  };
}

export class ConfigurationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid application configuration:\n- ${issues.join('\n- ')}`);
    this.name = 'ConfigurationError';
    this.issues = issues;
  }
}

const optionalSecret = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

/**
 * Normalise a blank value to `undefined` before validation.
 *
 * The checked-in `.env` template documents optional integration keys as
 * `KEY=` (present but empty), and `z.string().optional()` accepts only
 * `undefined` — not `''`. Wrapping an optional schema keeps "unset" and
 * "blank" equivalent so a development environment boots without every
 * third-party credential present.
 */
const optionalWhenBlank = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    schema,
  );

const optionalUrl = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .url()
    .refine((value) => value.startsWith('https://') || value.startsWith('http://'), {
      message: 'must use http or https',
    })
    .optional(),
);

const booleanString = (defaultValue: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(defaultValue)
    .transform((value) => value === 'true');

const BooleanStringSchema = booleanString('false');
const BooleanStringTrueByDefaultSchema = booleanString('true');

const EnabledModulesSchema = z
  .string()
  .default(MODULE_NAMES.join(','))
  .transform((value, context) => {
    const names = value
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);

    const unique = new Set(names);
    if (unique.size !== names.length) {
      context.addIssue({
        code: 'custom',
        message: 'MODULES_ENABLED must not contain duplicate module names',
      });
    }

    const unknown = names.filter((name) => !MODULE_NAMES.includes(name as ModuleName));
    if (unknown.length > 0) {
      context.addIssue({
        code: 'custom',
        message: `unknown module(s): ${unknown.join(', ')}. Valid values: ${MODULE_NAMES.join(', ')}`,
      });
    }

    return names as ModuleName[];
  });

const CorsOriginsSchema = z
  .string()
  .default('')
  .transform((value, context) => {
    const origins = value
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);

    for (const origin of origins) {
      try {
        const url = new URL(origin);
        const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
        if (!isHttp || url.origin !== origin) {
          throw new Error('invalid origin');
        }
      } catch {
        context.addIssue({
          code: 'custom',
          message: `CORS_ORIGINS contains an invalid origin: ${origin}`,
        });
      }
    }

    return [...new Set(origins)];
  });

const ApiPrefixSchema = z
  .string()
  .regex(
    /^\/(?:[a-zA-Z0-9_-]+)(?:\/[a-zA-Z0-9_-]+)*$/,
    'API_PREFIX must start with / and must not end with /',
  )
  .default('/api/v1');

const BodyLimitSchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?(?:b|kb|mb|gb)$/i, 'BODY_LIMIT must be a size such as 512kb or 1mb')
  .default('1mb')
  .transform((value) => value.toLowerCase());

const DeepSeekBaseUrlSchema = z
  .url()
  .default('https://api.deepseek.com')
  .refine((value) => value.startsWith('https://') || value.startsWith('http://'), {
    message: 'DEEPSEEK_BASE_URL must use http or https',
  });

const FacebookGraphBaseUrlSchema = z
  .url()
  .default('https://graph.facebook.com')
  .refine((value) => value.startsWith('https://') || value.startsWith('http://'), {
    message: 'FACEBOOK_GRAPH_BASE_URL must use http or https',
  });

function isBase64EncodedKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return false;
  }
  return Buffer.from(value, 'base64').length === 32;
}

const TokenEncryptionKeySchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .refine(isBase64EncodedKey, {
      message: 'FACEBOOK_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key',
    })
    .optional(),
);

const OUTREACH_CHANNEL_NAMES = ['email', 'sms', 'whatsapp'] as const;

type OutreachChannelName = (typeof OUTREACH_CHANNEL_NAMES)[number];

function isValidTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function timeOfDayToMinutes(value: string): number {
  const [hours, minutes] = value.split(':');
  return Number(hours) * 60 + Number(minutes);
}

function timeOfDaySchema(defaultValue: string) {
  return z
    .string()
    .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'must be a 24-hour time such as 20:00')
    .default(defaultValue)
    .transform(timeOfDayToMinutes);
}

const TimeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(isValidTimeZone, { message: 'must be a valid IANA time zone' });

const OutreachChannelsSchema = z
  .string()
  .default('email')
  .transform((value, context) => {
    const names = value
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);

    if (names.length === 0) {
      context.addIssue({
        code: 'custom',
        message: 'OUTREACH_CHANNELS must list at least one channel',
      });
    }
    if (new Set(names).size !== names.length) {
      context.addIssue({
        code: 'custom',
        message: 'OUTREACH_CHANNELS must not contain duplicates',
      });
    }
    const unknown = names.filter(
      (name) => !(OUTREACH_CHANNEL_NAMES as readonly string[]).includes(name),
    );
    if (unknown.length > 0) {
      context.addIssue({
        code: 'custom',
        message: `unknown outreach channel(s): ${unknown.join(', ')}. Valid values: ${OUTREACH_CHANNEL_NAMES.join(', ')}`,
      });
    }

    return names as readonly OutreachChannelName[];
  });

const EmailAddressSchema = z
  .string()
  .trim()
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'must be a valid email address');

const TwilioAccountSidSchema = z
  .string()
  .trim()
  .regex(/^AC[0-9a-fA-F]{32}$/, 'must look like AC followed by 32 hex characters');

const E164Schema = z
  .string()
  .trim()
  .regex(/^\+[1-9]\d{7,14}$/, 'must be an E.164 number such as +447700900123');

const WhatsAppPhoneNumberIdSchema = z
  .string()
  .trim()
  .regex(/^\d{5,32}$/, 'must be a numeric WhatsApp phone number id');

const RawEnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().trim().min(1).default('0.0.0.0'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    API_PREFIX: ApiPrefixSchema,
    TRUST_PROXY: BooleanStringSchema,

    CORS_ORIGINS: CorsOriginsSchema,
    MODULES_ENABLED: EnabledModulesSchema,

    DATABASE_URL: z
      .string()
      .min(1)
      .refine((value) => /^postgres(?:ql)?:\/\//.test(value), {
        message: 'DATABASE_URL must be a postgresql:// connection string',
      }),
    DATABASE_SSL: BooleanStringSchema,
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(5000),
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(250).max(300_000).default(15_000),

    AUTH_MODE: z.enum(AUTH_MODE_VALUES).optional(),
    AUTH_ISSUER: optionalSecret,
    AUTH_AUDIENCE: optionalSecret,
    AUTH_JWKS_URI: optionalUrl,
    AUTH_HMAC_SECRET: optionalSecret,
    AUTH_JWKS_CACHE_TTL_MS: z.coerce.number().int().min(1000).max(86_400_000).default(600_000),
    AUTH_CLOCK_TOLERANCE_SECONDS: z.coerce.number().int().min(0).max(300).default(30),
    AUTH_REQUIRE_MEMBERSHIP: BooleanStringTrueByDefaultSchema,
    AUTH_MEMBERSHIP_CACHE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),

    DEEPSEEK_API_KEY: optionalSecret,
    DEEPSEEK_BASE_URL: DeepSeekBaseUrlSchema,
    DEEPSEEK_MODEL: z.string().trim().min(1).default('deepseek-chat'),
    DEEPSEEK_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(45_000),

    STRIPE_SECRET_KEY: optionalSecret,
    STRIPE_WEBHOOK_SECRET: optionalSecret,
    STRIPE_CHECKOUT_SUCCESS_URL: optionalUrl,
    STRIPE_CHECKOUT_CANCEL_URL: optionalUrl,

    FACEBOOK_APP_ID: optionalSecret,
    FACEBOOK_APP_SECRET: optionalSecret,
    FACEBOOK_WEBHOOK_VERIFY_TOKEN: optionalSecret,
    FACEBOOK_GRAPH_BASE_URL: FacebookGraphBaseUrlSchema,
    FACEBOOK_GRAPH_API_VERSION: z
      .string()
      .regex(/^v\d{1,2}\.\d{1,2}$/, 'FACEBOOK_GRAPH_API_VERSION must look like v21.0')
      .default('v21.0'),
    FACEBOOK_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
    FACEBOOK_TOKEN_ENCRYPTION_KEY: TokenEncryptionKeySchema,

    OUTREACH_CHANNELS: OutreachChannelsSchema,
    OUTREACH_SENDER_NAME: z.string().trim().min(1).max(80).default('your loft conversion team'),
    OUTREACH_QUIET_HOURS_START: timeOfDaySchema('20:00'),
    OUTREACH_QUIET_HOURS_END: timeOfDaySchema('08:00'),
    OUTREACH_TIME_ZONE: TimeZoneSchema.default('Europe/London'),
    OUTREACH_DAILY_LIMIT: z.coerce.number().int().min(1).max(500).default(50),
    OUTREACH_DISPATCH_INTERVAL_MS: z.coerce.number().int().min(250).max(300_000).default(1000),
    OUTREACH_DISPATCH_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
    OUTREACH_DISPATCH_LEASE_MS: z.coerce.number().int().min(5000).max(600_000).default(60_000),
    OUTREACH_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
    OUTREACH_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(1000).max(600_000).default(30_000),
    OUTREACH_RETRY_MAX_DELAY_MS: z.coerce
      .number()
      .int()
      .min(1000)
      .max(86_400_000)
      .default(3_600_000),
    OUTREACH_PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(15_000),

    SENDGRID_API_KEY: optionalSecret,
    SENDGRID_WEBHOOK_VERIFICATION_KEY: optionalSecret,
    SENDGRID_BASE_URL: z
      .url()
      .default('https://api.sendgrid.com')
      .refine((value) => value.startsWith('https://') || value.startsWith('http://'), {
        message: 'SENDGRID_BASE_URL must use http or https',
      }),
    OUTREACH_EMAIL_FROM_ADDRESS: optionalWhenBlank(EmailAddressSchema.optional()),
    OUTREACH_EMAIL_FROM_NAME: z.string().trim().min(1).max(80).default('Loft Conversions'),

    TWILIO_ACCOUNT_SID: optionalWhenBlank(TwilioAccountSidSchema.optional()),
    TWILIO_AUTH_TOKEN: optionalSecret,
    TWILIO_FROM_NUMBER: optionalWhenBlank(E164Schema.optional()),
    TWILIO_BASE_URL: z
      .url()
      .default('https://api.twilio.com')
      .refine((value) => value.startsWith('https://') || value.startsWith('http://'), {
        message: 'TWILIO_BASE_URL must use http or https',
      }),

    WHATSAPP_PHONE_NUMBER_ID: optionalWhenBlank(WhatsAppPhoneNumberIdSchema.optional()),
    WHATSAPP_ACCESS_TOKEN: optionalSecret,
    WHATSAPP_APP_SECRET: optionalSecret,
    WHATSAPP_VERIFY_TOKEN: optionalSecret,
    WHATSAPP_GRAPH_BASE_URL: z
      .url()
      .default('https://graph.facebook.com')
      .refine((value) => value.startsWith('https://') || value.startsWith('http://'), {
        message: 'WHATSAPP_GRAPH_BASE_URL must use http or https',
      }),
    WHATSAPP_API_VERSION: z
      .string()
      .regex(/^v\d{1,2}\.\d{1,2}$/, 'WHATSAPP_API_VERSION must look like v21.0')
      .default('v21.0'),

    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    INTAKE_HASH_SALT: optionalSecret,
    LEAD_RETENTION_MONTHS: z.coerce.number().int().min(1).max(120).default(24),
    REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300_000).default(30_000),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(10_000),
    BODY_LIMIT: BodyLimitSchema,
    RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(1_000_000).default(300),
  })
  .superRefine((env, context) => {
    const authMode = normalizeAuthMode(env.AUTH_MODE);

    if (authMode === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message:
          'AUTH_MODE must be set explicitly: "oidc" or "hmac" for any deployment, "development" only for local work',
      });
    }

    if (env.NODE_ENV === 'production' && authMode === 'development') {
      context.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message:
          'AUTH_MODE must not be "development" (or its deprecated alias "disabled") in production',
      });
    }

    if (authMode === 'oidc') {
      if (env.AUTH_ISSUER === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_ISSUER'],
          message: 'AUTH_ISSUER is required when AUTH_MODE is "oidc"',
        });
      }
      if (env.AUTH_AUDIENCE === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_AUDIENCE'],
          message: 'AUTH_AUDIENCE is required when AUTH_MODE is "oidc"',
        });
      }
      if (env.AUTH_JWKS_URI === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_JWKS_URI'],
          message: 'AUTH_JWKS_URI is required when AUTH_MODE is "oidc"',
        });
      } else if (env.NODE_ENV === 'production' && !env.AUTH_JWKS_URI.startsWith('https://')) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_JWKS_URI'],
          message: 'AUTH_JWKS_URI must use https in production',
        });
      }
      if (env.AUTH_HMAC_SECRET !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_HMAC_SECRET'],
          message: 'AUTH_HMAC_SECRET is only valid when AUTH_MODE is "hmac"',
        });
      }
    }

    if (authMode === 'hmac') {
      if (env.AUTH_HMAC_SECRET === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_HMAC_SECRET'],
          message: 'AUTH_HMAC_SECRET is required when AUTH_MODE is "hmac"',
        });
      } else if (env.AUTH_HMAC_SECRET.length < 32) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_HMAC_SECRET'],
          message: 'AUTH_HMAC_SECRET must be at least 32 characters',
        });
      }
      if (env.AUTH_JWKS_URI !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['AUTH_JWKS_URI'],
          message: 'AUTH_JWKS_URI is only valid when AUTH_MODE is "oidc"',
        });
      }
    }

    if (env.NODE_ENV === 'production' && !env.AUTH_REQUIRE_MEMBERSHIP) {
      context.addIssue({
        code: 'custom',
        path: ['AUTH_REQUIRE_MEMBERSHIP'],
        message: 'AUTH_REQUIRE_MEMBERSHIP must be true in production',
      });
    }

    if (env.MODULES_ENABLED.includes('billing') && !env.MODULES_ENABLED.includes('tenant')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'billing requires tenant to be enabled for eligibility checks',
      });
    }

    if (env.MODULES_ENABLED.includes('discovery') && !env.MODULES_ENABLED.includes('tenant')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'discovery requires tenant to be enabled for eligibility checks',
      });
    }

    if (env.MODULES_ENABLED.includes('ai-engine') && !env.MODULES_ENABLED.includes('tenant')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'ai-engine requires tenant to be enabled for eligibility checks',
      });
    }

    if (env.MODULES_ENABLED.includes('ai-engine') && !env.MODULES_ENABLED.includes('discovery')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'ai-engine requires discovery to be enabled for lead lookups',
      });
    }

    if (env.MODULES_ENABLED.includes('outreach') && !env.MODULES_ENABLED.includes('tenant')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'outreach requires tenant to be enabled for eligibility checks',
      });
    }

    if (env.MODULES_ENABLED.includes('outreach') && !env.MODULES_ENABLED.includes('discovery')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'outreach requires discovery to be enabled for lead contact lookups',
      });
    }

    if (env.MODULES_ENABLED.includes('crm') && !env.MODULES_ENABLED.includes('tenant')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'crm requires tenant to be enabled for eligibility checks',
      });
    }

    if (env.MODULES_ENABLED.includes('crm') && !env.MODULES_ENABLED.includes('discovery')) {
      context.addIssue({
        code: 'custom',
        path: ['MODULES_ENABLED'],
        message: 'crm requires discovery to be enabled for lead projections',
      });
    }

    if (env.NODE_ENV !== 'production') {
      return;
    }

    if (env.MODULES_ENABLED.includes('billing')) {
      if (env.STRIPE_SECRET_KEY === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['STRIPE_SECRET_KEY'],
          message: 'STRIPE_SECRET_KEY is required in production when billing is enabled',
        });
      }
      if (env.STRIPE_WEBHOOK_SECRET === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['STRIPE_WEBHOOK_SECRET'],
          message: 'STRIPE_WEBHOOK_SECRET is required in production when billing is enabled',
        });
      }
      if (env.STRIPE_CHECKOUT_SUCCESS_URL === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['STRIPE_CHECKOUT_SUCCESS_URL'],
          message: 'STRIPE_CHECKOUT_SUCCESS_URL is required in production when billing is enabled',
        });
      }
      if (env.STRIPE_CHECKOUT_CANCEL_URL === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['STRIPE_CHECKOUT_CANCEL_URL'],
          message: 'STRIPE_CHECKOUT_CANCEL_URL is required in production when billing is enabled',
        });
      }
    }

    if (env.MODULES_ENABLED.includes('discovery')) {
      if (env.FACEBOOK_APP_ID === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['FACEBOOK_APP_ID'],
          message: 'FACEBOOK_APP_ID is required in production when discovery is enabled',
        });
      }
      if (env.FACEBOOK_APP_SECRET === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['FACEBOOK_APP_SECRET'],
          message: 'FACEBOOK_APP_SECRET is required in production when discovery is enabled',
        });
      }
      if (env.FACEBOOK_WEBHOOK_VERIFY_TOKEN === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['FACEBOOK_WEBHOOK_VERIFY_TOKEN'],
          message:
            'FACEBOOK_WEBHOOK_VERIFY_TOKEN is required in production when discovery is enabled',
        });
      }
      if (env.FACEBOOK_TOKEN_ENCRYPTION_KEY === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['FACEBOOK_TOKEN_ENCRYPTION_KEY'],
          message:
            'FACEBOOK_TOKEN_ENCRYPTION_KEY is required in production when discovery is enabled',
        });
      }
    }

    if (env.MODULES_ENABLED.includes('outreach')) {
      if (env.OUTREACH_CHANNELS.includes('email')) {
        if (env.SENDGRID_API_KEY === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['SENDGRID_API_KEY'],
            message: 'SENDGRID_API_KEY is required in production when the email channel is enabled',
          });
        }
        if (env.OUTREACH_EMAIL_FROM_ADDRESS === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['OUTREACH_EMAIL_FROM_ADDRESS'],
            message:
              'OUTREACH_EMAIL_FROM_ADDRESS is required in production when the email channel is enabled',
          });
        }
        if (env.SENDGRID_WEBHOOK_VERIFICATION_KEY === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['SENDGRID_WEBHOOK_VERIFICATION_KEY'],
            message:
              'SENDGRID_WEBHOOK_VERIFICATION_KEY is required in production when the email channel is enabled',
          });
        }
      }

      if (env.OUTREACH_CHANNELS.includes('sms')) {
        if (env.TWILIO_ACCOUNT_SID === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['TWILIO_ACCOUNT_SID'],
            message: 'TWILIO_ACCOUNT_SID is required in production when the sms channel is enabled',
          });
        }
        if (env.TWILIO_AUTH_TOKEN === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['TWILIO_AUTH_TOKEN'],
            message: 'TWILIO_AUTH_TOKEN is required in production when the sms channel is enabled',
          });
        }
        if (env.TWILIO_FROM_NUMBER === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['TWILIO_FROM_NUMBER'],
            message: 'TWILIO_FROM_NUMBER is required in production when the sms channel is enabled',
          });
        }
      }

      if (env.OUTREACH_CHANNELS.includes('whatsapp')) {
        if (env.WHATSAPP_PHONE_NUMBER_ID === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['WHATSAPP_PHONE_NUMBER_ID'],
            message:
              'WHATSAPP_PHONE_NUMBER_ID is required in production when the whatsapp channel is enabled',
          });
        }
        if (env.WHATSAPP_ACCESS_TOKEN === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['WHATSAPP_ACCESS_TOKEN'],
            message:
              'WHATSAPP_ACCESS_TOKEN is required in production when the whatsapp channel is enabled',
          });
        }
        if (env.WHATSAPP_APP_SECRET === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['WHATSAPP_APP_SECRET'],
            message:
              'WHATSAPP_APP_SECRET is required in production when the whatsapp channel is enabled',
          });
        }
        if (env.WHATSAPP_VERIFY_TOKEN === undefined) {
          context.addIssue({
            code: 'custom',
            path: ['WHATSAPP_VERIFY_TOKEN'],
            message:
              'WHATSAPP_VERIFY_TOKEN is required in production when the whatsapp channel is enabled',
          });
        }
      }
    }
  });

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

export function loadConfig(environment: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = RawEnvSchema.safeParse(environment);

  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join('.') : 'environment';
      return `${path}: ${issue.message}`;
    });
    throw new ConfigurationError(issues);
  }

  const env = parsed.data;
  const enabled = MODULE_ORDER.filter((name) => env.MODULES_ENABLED.includes(name));

  // Defence in depth: the schema rejects an unset AUTH_MODE, and this guard
  // makes it impossible to reach the configuration object with an ambiguous
  // authentication posture even if validation is ever bypassed.
  const authMode = normalizeAuthMode(env.AUTH_MODE);
  if (authMode === undefined) {
    throw new ConfigurationError([
      'AUTH_MODE: AUTH_MODE must be set explicitly ("oidc" or "hmac" for any deployment)',
    ]);
  }

  return {
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    server: {
      host: env.HOST,
      port: env.PORT,
      apiPrefix: env.API_PREFIX,
      trustProxy: env.TRUST_PROXY,
      requestTimeoutMs: env.REQUEST_TIMEOUT_MS,
      shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    },
    database: {
      url: env.DATABASE_URL,
      ssl: env.DATABASE_SSL,
      poolMax: env.DATABASE_POOL_MAX,
      connectionTimeoutMs: env.DATABASE_CONNECTION_TIMEOUT_MS,
      statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
    },
    http: {
      corsOrigins: env.CORS_ORIGINS,
      bodyLimit: env.BODY_LIMIT,
      rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
      rateLimitMax: env.RATE_LIMIT_MAX,
    },
    logging: {
      level: env.LOG_LEVEL,
    },
    privacy: {
      leadRetentionMonths: env.LEAD_RETENTION_MONTHS,
      ...(env.INTAKE_HASH_SALT === undefined ? {} : { intakeHashSalt: env.INTAKE_HASH_SALT }),
    },
    modules: {
      enabled,
    },
    auth: {
      mode: authMode,
      jwksCacheTtlMs: env.AUTH_JWKS_CACHE_TTL_MS,
      clockToleranceSeconds: env.AUTH_CLOCK_TOLERANCE_SECONDS,
      membershipRequired: env.AUTH_REQUIRE_MEMBERSHIP,
      membershipCacheTtlMs: env.AUTH_MEMBERSHIP_CACHE_TTL_MS,
      ...(env.AUTH_ISSUER === undefined ? {} : { issuer: env.AUTH_ISSUER }),
      ...(env.AUTH_AUDIENCE === undefined ? {} : { audience: env.AUTH_AUDIENCE }),
      ...(env.AUTH_JWKS_URI === undefined ? {} : { jwksUri: env.AUTH_JWKS_URI }),
      ...(env.AUTH_HMAC_SECRET === undefined ? {} : { hmacSecret: env.AUTH_HMAC_SECRET }),
    },
    integrations: {
      deepseek: {
        baseUrl: normalizeBaseUrl(env.DEEPSEEK_BASE_URL),
        model: env.DEEPSEEK_MODEL,
        timeoutMs: env.DEEPSEEK_TIMEOUT_MS,
        ...(env.DEEPSEEK_API_KEY === undefined ? {} : { apiKey: env.DEEPSEEK_API_KEY }),
      },
      stripe: {
        ...(env.STRIPE_SECRET_KEY === undefined ? {} : { secretKey: env.STRIPE_SECRET_KEY }),
        ...(env.STRIPE_WEBHOOK_SECRET === undefined
          ? {}
          : { webhookSecret: env.STRIPE_WEBHOOK_SECRET }),
        ...(env.STRIPE_CHECKOUT_SUCCESS_URL === undefined
          ? {}
          : { checkoutSuccessUrl: env.STRIPE_CHECKOUT_SUCCESS_URL }),
        ...(env.STRIPE_CHECKOUT_CANCEL_URL === undefined
          ? {}
          : { checkoutCancelUrl: env.STRIPE_CHECKOUT_CANCEL_URL }),
      },
      facebook: {
        graphBaseUrl: normalizeBaseUrl(env.FACEBOOK_GRAPH_BASE_URL),
        apiVersion: env.FACEBOOK_GRAPH_API_VERSION,
        timeoutMs: env.FACEBOOK_TIMEOUT_MS,
        ...(env.FACEBOOK_APP_ID === undefined ? {} : { appId: env.FACEBOOK_APP_ID }),
        ...(env.FACEBOOK_APP_SECRET === undefined ? {} : { appSecret: env.FACEBOOK_APP_SECRET }),
        ...(env.FACEBOOK_WEBHOOK_VERIFY_TOKEN === undefined
          ? {}
          : { webhookVerifyToken: env.FACEBOOK_WEBHOOK_VERIFY_TOKEN }),
        ...(env.FACEBOOK_TOKEN_ENCRYPTION_KEY === undefined
          ? {}
          : { tokenEncryptionKey: env.FACEBOOK_TOKEN_ENCRYPTION_KEY }),
      },
      outreach: {
        channels: env.OUTREACH_CHANNELS,
        senderName: env.OUTREACH_SENDER_NAME,
        email: {
          baseUrl: normalizeBaseUrl(env.SENDGRID_BASE_URL),
          fromName: env.OUTREACH_EMAIL_FROM_NAME,
          timeoutMs: env.OUTREACH_PROVIDER_TIMEOUT_MS,
          ...(env.SENDGRID_API_KEY === undefined ? {} : { apiKey: env.SENDGRID_API_KEY }),
          ...(env.OUTREACH_EMAIL_FROM_ADDRESS === undefined
            ? {}
            : { fromAddress: env.OUTREACH_EMAIL_FROM_ADDRESS }),
          ...(env.SENDGRID_WEBHOOK_VERIFICATION_KEY === undefined
            ? {}
            : { webhookVerificationKey: env.SENDGRID_WEBHOOK_VERIFICATION_KEY }),
        },
        sms: {
          baseUrl: normalizeBaseUrl(env.TWILIO_BASE_URL),
          timeoutMs: env.OUTREACH_PROVIDER_TIMEOUT_MS,
          ...(env.TWILIO_ACCOUNT_SID === undefined ? {} : { accountSid: env.TWILIO_ACCOUNT_SID }),
          ...(env.TWILIO_AUTH_TOKEN === undefined ? {} : { authToken: env.TWILIO_AUTH_TOKEN }),
          ...(env.TWILIO_FROM_NUMBER === undefined ? {} : { fromNumber: env.TWILIO_FROM_NUMBER }),
        },
        whatsapp: {
          baseUrl: normalizeBaseUrl(env.WHATSAPP_GRAPH_BASE_URL),
          apiVersion: env.WHATSAPP_API_VERSION,
          timeoutMs: env.OUTREACH_PROVIDER_TIMEOUT_MS,
          ...(env.WHATSAPP_PHONE_NUMBER_ID === undefined
            ? {}
            : { phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID }),
          ...(env.WHATSAPP_ACCESS_TOKEN === undefined
            ? {}
            : { accessToken: env.WHATSAPP_ACCESS_TOKEN }),
          ...(env.WHATSAPP_APP_SECRET === undefined ? {} : { appSecret: env.WHATSAPP_APP_SECRET }),
          ...(env.WHATSAPP_VERIFY_TOKEN === undefined
            ? {}
            : { verifyToken: env.WHATSAPP_VERIFY_TOKEN }),
        },
        quietHours: {
          startMinute: env.OUTREACH_QUIET_HOURS_START,
          endMinute: env.OUTREACH_QUIET_HOURS_END,
          timeZone: env.OUTREACH_TIME_ZONE,
        },
        dailyLimit: env.OUTREACH_DAILY_LIMIT,
        dispatch: {
          intervalMs: env.OUTREACH_DISPATCH_INTERVAL_MS,
          batchSize: env.OUTREACH_DISPATCH_BATCH_SIZE,
          leaseMs: env.OUTREACH_DISPATCH_LEASE_MS,
          maxAttempts: env.OUTREACH_MAX_ATTEMPTS,
          baseRetryDelayMs: env.OUTREACH_RETRY_BASE_DELAY_MS,
          maxRetryDelayMs: env.OUTREACH_RETRY_MAX_DELAY_MS,
        },
      },
    },
  };
}
