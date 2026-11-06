import type { AuthenticatedPrincipal } from '../shared/auth/principal.js';
import 'node:http';

declare module 'node:http' {
  interface IncomingMessage {
    /**
     * Exact bytes captured by express.json({ verify }) before JSON parsing.
     * Stripe signature verification requires the untouched payload.
     */
    rawBody?: Buffer;
  }
}

declare global {
  namespace Express {
    interface Request {
      rawBody?: Buffer;
      /**
       * Principal established by the API gateway's authentication middleware.
       * It is the only trusted source of tenant and user identity; route
       * parameters are corroborating values, never authorization.
       */
      auth?: AuthenticatedPrincipal;
    }
  }
}

export {};
