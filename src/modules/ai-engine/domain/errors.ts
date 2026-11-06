import { AppError } from '../../../shared/index.js';

/**
 * Domain errors for the ai-engine bounded context.
 *
 * Every error carries a stable machine-readable code so HTTP clients and
 * operators can distinguish an invalid scoring request from a corrupted stored
 * evaluation. `AppError` is the shared kernel's only error contract; the domain
 * never throws bare strings.
 */
export function invalidScoringInput(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_SCORING_INPUT',
    details: { field },
  });
}

export function invalidScoringConfiguration(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_SCORING_CONFIGURATION',
    details: { field },
  });
}

export function assessmentDataCorrupt(field: string): AppError {
  return new AppError(`Stored lead assessment has an invalid ${field}`, {
    statusCode: 500,
    code: 'LEAD_ASSESSMENT_DATA_CORRUPT',
    details: { field },
  });
}

export function configurationDataCorrupt(field: string): AppError {
  return new AppError(`Stored scoring configuration has an invalid ${field}`, {
    statusCode: 500,
    code: 'SCORING_CONFIGURATION_DATA_CORRUPT',
    details: { field },
  });
}

export function evaluationNotFound(): AppError {
  return new AppError('Lead evaluation not found', {
    statusCode: 404,
    code: 'EVALUATION_NOT_FOUND',
  });
}

export function leadNotFound(): AppError {
  return new AppError('Lead not found', {
    statusCode: 404,
    code: 'LEAD_NOT_FOUND',
  });
}

export function leadArchived(): AppError {
  return new AppError('An archived lead cannot be scored', {
    statusCode: 409,
    code: 'LEAD_ARCHIVED',
  });
}

export function scoringConfigurationConflict(expectedVersion: number): AppError {
  return new AppError('Scoring configuration was changed by another request; reload and retry', {
    statusCode: 409,
    code: 'SCORING_CONFIGURATION_CONFLICT',
    details: { expectedVersion },
  });
}

export function idempotencyKeyReused(): AppError {
  return new AppError('Idempotency-Key was already used with a different scoring request', {
    statusCode: 409,
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
}

export function invalidTenantId(): AppError {
  return new AppError('tenantId must be a UUID', {
    statusCode: 400,
    code: 'INVALID_TENANT_ID',
    details: { field: 'tenantId' },
  });
}

export function tenantNotFound(): AppError {
  return new AppError('Tenant not found', {
    statusCode: 404,
    code: 'TENANT_NOT_FOUND',
  });
}

export function tenantNotEligible(tenantStatus: string): AppError {
  return new AppError('Tenant must be active before using the AI engine', {
    statusCode: 409,
    code: 'TENANT_NOT_ELIGIBLE',
    details: { tenantStatus },
  });
}

export function invalidIdempotencyKey(): AppError {
  return new AppError('Idempotency-Key must be 1-128 URL-safe characters', {
    statusCode: 400,
    code: 'INVALID_IDEMPOTENCY_KEY',
    details: { field: 'idempotencyKey' },
  });
}
