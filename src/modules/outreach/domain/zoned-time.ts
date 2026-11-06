import { invalidSendingWindow, invalidTimeZone } from './errors.js';

/**
 * Time-zone arithmetic for sending windows.
 *
 * Quiet hours are a legal and reputational requirement: a "within 3 months"
 * homeowner must not receive an SMS at 03:00 because the server runs in UTC.
 * Rather than pull in a date library, the wall clock is read through
 * `Intl.DateTimeFormat` and converted back with the offset resolved at the
 * candidate instant, which also handles daylight-saving transitions.
 */
export interface LocalDateTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

export interface SendingWindow {
  readonly startMinute: number;
  readonly endMinute: number;
  readonly timeZone: string;
}

const MINUTES_PER_DAY = 24 * 60;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached !== undefined) {
    return cached;
  }

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw invalidTimeZone(timeZone);
  }

  formatters.set(timeZone, formatter);
  return formatter;
}

export function assertTimeZone(timeZone: string): void {
  formatterFor(timeZone);
}

interface ClockParts extends LocalDateTime {
  readonly second: number;
}

function readParts(date: Date, timeZone: string): ClockParts {
  const values = new Map<string, string>();
  for (const part of formatterFor(timeZone).formatToParts(date)) {
    values.set(part.type, part.value);
  }

  const read = (type: string): number => {
    const raw = values.get(type);
    const parsed = raw === undefined ? Number.NaN : Number(raw);
    if (!Number.isFinite(parsed)) {
      throw invalidTimeZone(timeZone);
    }
    return parsed;
  };

  // Some ICU builds render midnight as "24" with hour12:false.
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
  };
}

export function localDateTime(date: Date, timeZone: string): LocalDateTime {
  const parts = readParts(date, timeZone);
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour: parts.hour,
    minute: parts.minute,
  };
}

function localMinuteOfDay(date: Date, timeZone: string): number {
  const parts = readParts(date, timeZone);
  return parts.hour * 60 + parts.minute;
}

/** Stable local calendar key, used to bucket a tenant's daily send allowance. */
export function localDateKey(date: Date, timeZone: string): string {
  const parts = readParts(date, timeZone);
  return `${String(parts.year).padStart(4, '0')}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function offsetMs(date: Date, timeZone: string): number {
  const parts = readParts(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  const truncated = Math.floor(date.getTime() / 1_000) * 1_000;
  return asUtc - truncated;
}

function sameMinute(left: LocalDateTime, right: LocalDateTime): boolean {
  return (
    left.year === right.year &&
    left.month === right.month &&
    left.day === right.day &&
    left.hour === right.hour &&
    left.minute === right.minute
  );
}

function addDays(date: LocalDateTime, days: number): LocalDateTime {
  // Noon is immune to daylight-saving gaps, so it is a safe anchor for
  // calendar-day arithmetic.
  const anchor = new Date(Date.UTC(date.year, date.month - 1, date.day, 12) + days * MS_PER_DAY);
  return {
    year: anchor.getUTCFullYear(),
    month: anchor.getUTCMonth() + 1,
    day: anchor.getUTCDate(),
    hour: date.hour,
    minute: date.minute,
  };
}

/**
 * Converts a wall-clock time in `timeZone` to an instant. A wall time that does
 * not exist (the spring-forward gap) is pushed to the first real minute after
 * it, which is what an operator expects from "08:00" during a DST change.
 */
export function toInstant(local: LocalDateTime, timeZone: string): Date {
  const naive = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute);

  let candidate = naive;
  for (let pass = 0; pass < 3; pass += 1) {
    candidate = naive - offsetMs(new Date(candidate), timeZone);
  }

  const resolved = new Date(candidate);
  if (sameMinute(localDateTime(resolved, timeZone), local)) {
    return resolved;
  }

  // The wall time fell into the spring-forward gap. Return the first instant
  // whose local clock is at or after it, which matches how a scheduler should
  // behave: "08:00" during a DST change still sends at the first valid moment.
  const targetMinute = local.hour * 60 + local.minute;
  for (let minutes = 0; minutes <= 180; minutes += 15) {
    const probe = new Date(naive + minutes * MS_PER_MINUTE);
    const parts = localDateTime(probe, timeZone);
    const probeMinute = parts.hour * 60 + parts.minute;
    if (
      parts.year === local.year &&
      parts.month === local.month &&
      parts.day === local.day &&
      probeMinute >= targetMinute
    ) {
      return probe;
    }
  }

  return resolved;
}

function normalizedMinute(minuteOfDay: number): number {
  return ((Math.trunc(minuteOfDay) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

/**
 * The next instant whose local wall clock reads `minuteOfDay`, strictly after
 * `after`. It is used to hold intrusive messages until the sending window opens.
 */
export function nextLocalMinute(after: Date, timeZone: string, minuteOfDay: number): Date {
  const target = normalizedMinute(minuteOfDay);
  const current = readParts(after, timeZone);
  const currentMinute = current.hour * 60 + current.minute;
  const dayOffset = target > currentMinute ? 0 : 1;
  const targetTime: LocalDateTime = {
    ...addDays(current, dayOffset),
    hour: Math.floor(target / 60),
    minute: target % 60,
  };

  let candidate = toInstant(targetTime, timeZone);
  if (candidate.getTime() <= after.getTime()) {
    candidate = toInstant({ ...addDays(targetTime, 1) }, timeZone);
  }
  return candidate;
}

/** The window opening on the following local day, used when today's cap is spent. */
export function nextLocalMinuteTomorrow(after: Date, timeZone: string, minuteOfDay: number): Date {
  const target = normalizedMinute(minuteOfDay);
  const current = readParts(after, timeZone);
  const targetTime: LocalDateTime = {
    ...addDays(current, 1),
    hour: Math.floor(target / 60),
    minute: target % 60,
  };
  return toInstant(targetTime, timeZone);
}

export function isWithinSendingWindow(instant: Date, window: SendingWindow): boolean {
  const minute = localMinuteOfDay(instant, window.timeZone);
  const { startMinute, endMinute } = window;

  if (startMinute === endMinute) {
    return false;
  }
  if (startMinute < endMinute) {
    return minute >= startMinute && minute < endMinute;
  }
  // A window that crosses midnight, e.g. 20:00 -> 08:00.
  return minute >= startMinute || minute < endMinute;
}

export interface SendingWindowOptions {
  readonly startMinute: number;
  readonly endMinute: number;
  readonly timeZone: string;
}

export function createSendingWindow(options: SendingWindowOptions): SendingWindow {
  assertTimeZone(options.timeZone);
  if (
    !Number.isInteger(options.startMinute) ||
    !Number.isInteger(options.endMinute) ||
    options.startMinute < 0 ||
    options.startMinute >= MINUTES_PER_DAY ||
    options.endMinute < 0 ||
    options.endMinute >= MINUTES_PER_DAY ||
    options.startMinute === options.endMinute
  ) {
    throw invalidSendingWindow();
  }

  return {
    startMinute: options.startMinute,
    endMinute: options.endMinute,
    timeZone: options.timeZone,
  };
}

/** Earliest instant at or after `instant` when a message may be sent. */
export function nextSendingInstant(instant: Date, window: SendingWindow): Date {
  if (isWithinSendingWindow(instant, window)) {
    return instant;
  }
  return nextLocalMinute(instant, window.timeZone, window.startMinute);
}
