import { channelPolicy, type Channel } from './channel.js';
import { nextSendingInstant, type SendingWindow } from './zoned-time.js';

/**
 * Cross-cutting outreach rules: retries, speed-to-lead and the daily allowance.
 *
 * Keeping them pure and in one file means the dispatcher and the tests share the
 * exact same arithmetic, and a policy change cannot silently diverge between
 * the two code paths.
 */
export interface RetryPolicy {
  /** Total attempts allowed per message, including the first. */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = Object.freeze({
  maxAttempts: 5,
  baseDelayMs: 30_000,
  maxDelayMs: 3_600_000,
});

export const MIN_DAILY_LIMIT = 1;
export const MAX_DAILY_LIMIT = 500;
export const DEFAULT_DAILY_LIMIT = 50;

/** UK-friendly default: no SMS or WhatsApp between 20:00 and 08:00 local time. */
export const DEFAULT_SENDING_WINDOW: SendingWindow = Object.freeze({
  startMinute: 8 * 60,
  endMinute: 20 * 60,
  timeZone: 'Europe/London',
});

/** Sales best practice for inbound loft enquiries; also measured in analytics. */
export const SPEED_TO_LEAD_TARGET_MS = 60_000;

/**
 * Exponential backoff without jitter. Determinism makes a retry schedule
 * reproducible in tests; the provider retry window, not the jitter, is what
 * prevents a thundering herd here because each message is leased individually.
 */
export function retryDelayMs(attempt: number, policy: RetryPolicy = DEFAULT_RETRY_POLICY): number {
  const exponent = Math.min(30, Math.max(0, Math.trunc(attempt) - 1));
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** exponent);
}

/**
 * Quiet hours apply only to intrusive channels; email can be delivered
 * overnight and read in the morning.
 */
export function nextAllowedDispatch(instant: Date, channel: Channel, window: SendingWindow): Date {
  return channelPolicy(channel).respectsQuietHours ? nextSendingInstant(instant, window) : instant;
}

export function isWithinSpeedToLead(
  triggeredAt: Date,
  sentAt: Date,
  targetMs: number = SPEED_TO_LEAD_TARGET_MS,
): boolean {
  const elapsed = sentAt.getTime() - triggeredAt.getTime();
  return elapsed >= 0 && elapsed <= targetMs;
}
