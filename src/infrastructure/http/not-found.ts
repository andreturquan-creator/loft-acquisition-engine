import type { RequestHandler } from 'express';
import { AppError } from '../../shared/domain/app-error.js';

export const notFoundHandler: RequestHandler = (request, _response, next) => {
  next(
    new AppError(`Route ${request.method} ${request.path} does not exist`, {
      statusCode: 404,
      code: 'ROUTE_NOT_FOUND',
    }),
  );
};
