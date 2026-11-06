import { randomUUID } from 'node:crypto';
import type { RequestHandler, Response } from 'express';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

/**
 * Establishes a request id before logging and routing. Incoming ids are
 * accepted only when they match a safe, bounded format.
 */
export const requestContext: RequestHandler = (request, response, next) => {
  const incoming = request.header('x-request-id');
  const requestId =
    incoming !== undefined && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();

  response.locals.requestId = requestId;
  // Keep pino-http's genReqId in sync with the trusted id used by the response
  // and error handler, even when the incoming header was rejected.
  request.headers['x-request-id'] = requestId;
  response.setHeader('x-request-id', requestId);
  next();
};

export function getRequestId(response: Response): string {
  const requestId: unknown = response.locals.requestId;
  return typeof requestId === 'string' ? requestId : 'unknown';
}
