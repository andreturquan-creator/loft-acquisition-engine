import type { AppError } from '../../../shared/index.js';

/**
 * Helpers for turning untrusted PostgreSQL values into domain snapshots.
 *
 * Every adapter passes its own corruption factory so a bad row is reported with
 * the owning module's error code, while the numeric/date coercion rules stay in
 * one audited place. `pg` returns `numeric` and `int8` as strings, so accepting
 * both shapes is required rather than defensive.
 */
export type CorruptFactory = (field: string) => AppError;

export function toNumber(value: unknown, field: string, corrupt: CorruptFactory): number {
  const candidate =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(candidate)) {
    throw corrupt(field);
  }
  return candidate;
}

export function toInteger(value: unknown, field: string, corrupt: CorruptFactory): number {
  const candidate = toNumber(value, field, corrupt);
  if (!Number.isSafeInteger(candidate)) {
    throw corrupt(field);
  }
  return candidate;
}

export function toText(value: unknown, field: string, corrupt: CorruptFactory): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw corrupt(field);
  }
  return value;
}

export function toNullableText(
  value: unknown,
  field: string,
  corrupt: CorruptFactory,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw corrupt(field);
  }
  return value;
}

export function toDate(value: unknown, field: string, corrupt: CorruptFactory): Date {
  if (!(value instanceof Date) && typeof value !== 'string') {
    throw corrupt(field);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw corrupt(field);
  }
  return date;
}

export function toNullableDate(
  value: unknown,
  field: string,
  corrupt: CorruptFactory,
): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toDate(value, field, corrupt);
}

export function toRecord(
  value: unknown,
  field: string,
  corrupt: CorruptFactory,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw corrupt(field);
  }
  return value as Record<string, unknown>;
}

export function toStringArray(value: unknown, field: string, corrupt: CorruptFactory): string[] {
  if (value === null || value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw corrupt(field);
  }
  return value as string[];
}

interface DatabaseError {
  readonly code?: unknown;
  readonly constraint?: unknown;
}

function databaseError(error: unknown): DatabaseError | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  return error;
}

/** PostgreSQL unique violation (23505), used to turn races into 409s. */
export function isUniqueViolation(error: unknown): boolean {
  return databaseError(error)?.code === '23505';
}
