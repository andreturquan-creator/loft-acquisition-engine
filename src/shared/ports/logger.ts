/**
 * Minimal logging contract exposed to modules. The concrete adapter is Pino,
 * but bounded contexts must not depend on that implementation.
 */
export interface Logger {
  trace(bindings: Record<string, unknown>, message: string): void;
  debug(bindings: Record<string, unknown>, message: string): void;
  info(bindings: Record<string, unknown>, message: string): void;
  warn(bindings: Record<string, unknown>, message: string): void;
  error(bindings: Record<string, unknown>, message: string): void;
  fatal(bindings: Record<string, unknown>, message: string): void;
}
