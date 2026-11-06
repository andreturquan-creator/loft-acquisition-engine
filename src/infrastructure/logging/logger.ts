import pino from 'pino';
import type { AppConfig } from '../../config/env.js';

const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["stripe-signature"]',
  'res.headers["set-cookie"]',
  '*.apiKey',
  '*.api_key',
  '*.secret',
  '*.secretKey',
  '*.token',
  '*.password',
];

export function createLogger(config: AppConfig): pino.Logger {
  return pino({
    level: config.logging.level,
    base: {
      service: 'loft-acquisition-engine',
      env: config.nodeEnv,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
    },
    redact: {
      paths: REDACTED_PATHS,
      censor: '[REDACTED]',
    },
  });
}
