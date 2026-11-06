export interface AppErrorOptions {
  readonly statusCode: number;
  readonly code: string;
  readonly expose?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/**
 * Operational error that can safely cross the HTTP boundary. Unexpected errors
 * are normalized to a generic 500 by the error middleware.
 */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly expose: boolean;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(message: string, options: AppErrorOptions) {
    super(message);
    this.name = 'AppError';
    this.statusCode = options.statusCode;
    this.code = options.code;
    this.expose = options.expose ?? options.statusCode < 500;
    this.details = options.details;

    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  static badRequest(message = 'Bad request', code = 'BAD_REQUEST'): AppError {
    return new AppError(message, { statusCode: 400, code });
  }

  static unauthorized(message = 'Authentication required'): AppError {
    return new AppError(message, { statusCode: 401, code: 'UNAUTHORIZED' });
  }

  static forbidden(message = 'Access denied'): AppError {
    return new AppError(message, { statusCode: 403, code: 'FORBIDDEN' });
  }

  static notFound(message = 'Resource not found'): AppError {
    return new AppError(message, { statusCode: 404, code: 'NOT_FOUND' });
  }

  static conflict(message = 'Resource already exists', code = 'CONFLICT'): AppError {
    return new AppError(message, { statusCode: 409, code });
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}
