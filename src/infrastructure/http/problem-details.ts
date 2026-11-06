import { STATUS_CODES } from 'node:http';

export interface ProblemDetailItem {
  readonly path: string;
  readonly message: string;
}

export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly instance: string;
  readonly code: string;
  readonly requestId: string;
  readonly errors?: readonly ProblemDetailItem[];
  readonly meta?: Readonly<Record<string, unknown>>;
}

interface ProblemDetailsInput {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly instance: string;
  readonly requestId: string;
  readonly errors?: readonly ProblemDetailItem[];
  readonly meta?: Readonly<Record<string, unknown>>;
}

export function createProblemDetails(input: ProblemDetailsInput): ProblemDetails {
  return {
    type: 'about:blank',
    title: STATUS_CODES[input.status] ?? 'Error',
    status: input.status,
    detail: input.detail,
    instance: input.instance,
    code: input.code,
    requestId: input.requestId,
    ...(input.errors === undefined ? {} : { errors: input.errors }),
    ...(input.meta === undefined ? {} : { meta: input.meta }),
  };
}
