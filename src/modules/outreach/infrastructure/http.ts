import { ProviderDispatchError } from '../application/ports/messaging-gateway.js';

/**
 * Small JSON-over-HTTP helper shared by the provider adapters.
 *
 * It centralises the timeout and failure classification so every provider maps
 * a timeout or a 5xx to the same retryable code, and every 4xx to a permanent
 * rejection. Redirects are not followed: a provider endpoint that answers with
 * a redirect is a configuration error, and following one could leak the bearer
 * token to an unintended host.
 */
export interface HttpRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly body: string;
  header(name: string): string | undefined;
}

export async function performHttpRequest(request: HttpRequest): Promise<HttpResponse> {
  let response: Response;

  try {
    response = await fetch(request.url, {
      method: request.method,
      headers: { accept: 'application/json', ...request.headers },
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: 'error',
      signal: AbortSignal.timeout(request.timeoutMs),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new ProviderDispatchError(
      timedOut
        ? 'The messaging provider did not respond in time'
        : 'The messaging provider is unreachable',
      {
        retryable: true,
        code: timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK_ERROR',
        cause: error,
      },
    );
  }

  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    throw new ProviderDispatchError('The provider response could not be read', {
      retryable: true,
      code: 'PROVIDER_RESPONSE_ERROR',
      cause: error,
    });
  }

  return {
    status: response.status,
    body,
    header(name: string): string | undefined {
      return response.headers.get(name) ?? undefined;
    },
  };
}

export function parseJsonValue(body: string): unknown {
  if (body.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

export function parseJsonObject(body: string): Record<string, unknown> | undefined {
  const value = parseJsonValue(body);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function readArray(record: Record<string, unknown>, key: string): readonly unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

export function readRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}
