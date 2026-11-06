import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { isAppError } from '../../shared/domain/app-error.js';
import type { Logger } from '../../shared/ports/logger.js';
import { createProblemDetails, type ProblemDetailItem } from './problem-details.js';
import { getRequestId } from './request-context.js';

interface NormalizedError {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly errors?: readonly ProblemDetailItem[];
  readonly meta?: Readonly<Record<string, unknown>>;
}

function isJsonBodyError(error: unknown): boolean {
  return (
    error instanceof SyntaxError && typeof error === 'object' && error !== null && 'body' in error
  );
}

function normalizeError(error: unknown): NormalizedError {
  if (isAppError(error)) {
    return {
      status: error.statusCode,
      code: error.code,
      detail: error.expose ? error.message : 'Internal server error',
      ...(error.expose && error.details !== undefined ? { meta: error.details } : {}),
    };
  }

  if (error instanceof ZodError) {
    return {
      status: 400,
      code: 'VALIDATION_FAILED',
      detail: 'Request validation failed',
      errors: error.issues.map((issue) => ({
        path: issue.path.length > 0 ? issue.path.map(String).join('.') : 'request',
        message: issue.message,
      })),
    };
  }

  if (isJsonBodyError(error)) {
    return {
      status: 400,
      code: 'MALFORMED_JSON',
      detail: 'Request body is not valid JSON',
    };
  }

  return {
    status: 500,
    code: 'INTERNAL_ERROR',
    detail: 'An unexpected error occurred',
  };
}

export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (error, request, response, next) => {
    if (response.headersSent) {
      next(error);
      return;
    }

    const normalized = normalizeError(error);
    const requestId = getRequestId(response);

    if (normalized.status >= 500) {
      logger.error(
        {
          err: error,
          requestId,
          method: request.method,
          path: request.originalUrl,
        },
        'unhandled request error',
      );
    } else {
      logger.debug(
        {
          requestId,
          method: request.method,
          path: request.originalUrl,
          status: normalized.status,
          code: normalized.code,
        },
        'request rejected',
      );
    }

    const problem = createProblemDetails({
      status: normalized.status,
      code: normalized.code,
      detail: normalized.detail,
      instance: request.originalUrl,
      requestId,
      ...(normalized.errors === undefined ? {} : { errors: normalized.errors }),
      ...(normalized.meta === undefined ? {} : { meta: normalized.meta }),
    });

    response
      .status(normalized.status)
      .type('application/problem+json')
      .setHeader('cache-control', 'no-store')
      .send(problem);
  };
}
