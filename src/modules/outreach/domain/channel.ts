import { invalidRecipient } from './errors.js';

/**
 * Supported communication channels.
 *
 * Each channel has a different address format, body ceiling and compliance
 * obligation, so those rules live in one place instead of being re-implemented
 * by every use case.
 */
export const CHANNELS = ['email', 'sms', 'whatsapp'] as const;

export type Channel = (typeof CHANNELS)[number];

export interface ChannelPolicy {
  readonly channel: Channel;
  readonly maxBodyLength: number;
  readonly maxSubjectLength: number;
  readonly requiresSubject: boolean;
  readonly allowsSubject: boolean;
  readonly requiresProviderTemplate: boolean;
  /** SMS and WhatsApp are intrusive; email is not time-sensitive. */
  readonly respectsQuietHours: boolean;
  /** Appended when the rendered body does not already carry an opt-out. */
  readonly optOutNotice: string;
}

export const CHANNEL_POLICIES: Readonly<Record<Channel, ChannelPolicy>> = Object.freeze({
  email: Object.freeze({
    channel: 'email',
    maxBodyLength: 20_000,
    maxSubjectLength: 200,
    requiresSubject: true,
    allowsSubject: true,
    requiresProviderTemplate: false,
    respectsQuietHours: false,
    optOutNotice: '\n\nReply to this email to stop receiving messages from us.',
  }),
  sms: Object.freeze({
    channel: 'sms',
    maxBodyLength: 1_600,
    maxSubjectLength: 0,
    requiresSubject: false,
    allowsSubject: false,
    requiresProviderTemplate: false,
    respectsQuietHours: true,
    optOutNotice: '\n\nReply STOP to opt out.',
  }),
  whatsapp: Object.freeze({
    channel: 'whatsapp',
    maxBodyLength: 1_024,
    maxSubjectLength: 0,
    requiresSubject: false,
    allowsSubject: false,
    requiresProviderTemplate: true,
    respectsQuietHours: true,
    optOutNotice: '\n\nReply STOP to opt out.',
  }),
});

export function isChannel(value: unknown): value is Channel {
  return typeof value === 'string' && (CHANNELS as readonly string[]).includes(value);
}

export function channelPolicy(channel: Channel): ChannelPolicy {
  return CHANNEL_POLICIES[channel];
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const E164_PATTERN = /^\+[1-9]\d{7,14}$/;
const EMAIL_MAX_LENGTH = 254;
function stripControlCharacters(value: string): string {
  let result = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    // Tab and newline are meaningful in a message body; every other control
    // character is removed because providers reject them.
    if (code === 9 || code === 10) {
      result += character;
      continue;
    }
    if (code < 32 || code === 127) {
      continue;
    }
    result += character;
  }
  return result;
}

function normalizePhone(channel: Channel, raw: string): string {
  let compact = raw.trim().replace(/[\s().-]/g, '');
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  }
  if (!E164_PATTERN.test(compact)) {
    throw invalidRecipient(channel, 'Expected an international number such as +447700900123');
  }
  return compact;
}

/**
 * Normalises and validates an address for a channel.
 *
 * Email is lower-cased because local parts are case-insensitive in practice and
 * a stable form makes suppression lookups reliable. Phone numbers are canonical
 * E.164, which is the only format the SMS and WhatsApp providers accept.
 */
export function normalizeRecipient(channel: Channel, raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw invalidRecipient(channel, 'Recipient is empty');
  }

  if (channel === 'email') {
    const email = trimmed.toLowerCase();
    if (email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) {
      throw invalidRecipient('email', 'Expected a single email address');
    }
    return email;
  }

  return normalizePhone(channel, trimmed);
}

export function isRecipientForChannel(channel: Channel, recipient: string): boolean {
  if (channel === 'email') {
    return recipient.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(recipient);
  }
  return E164_PATTERN.test(recipient);
}

/** Collapses line endings and removes characters that providers reject. */
export function sanitizeBody(value: string): string {
  return stripControlCharacters(value.replace(/\r\n?/g, '\n')).trim();
}

/** Subjects are single-line: whitespace is collapsed and header injection removed. */
export function sanitizeSubject(value: string): string {
  return stripControlCharacters(value.replace(/[\r\n]+/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

const OPT_OUT_PATTERN = /(reply\s+stop|opt\s*out|unsubscribe|stop\s+receiving)/i;

function hasOptOutNotice(body: string): boolean {
  return OPT_OUT_PATTERN.test(body);
}

/**
 * Adds the channel's opt-out notice when the author has not already included
 * one. UK PECR requires an unsubscribe route on direct marketing, so this is
 * applied by the aggregate rather than trusted to template authors.
 */
export function applyOptOutNotice(channel: Channel, body: string): string {
  if (hasOptOutNotice(body)) {
    return body;
  }
  return `${body}${channelPolicy(channel).optOutNotice}`;
}

/** Value used for `{{propertyType}}` in templates; never a raw provider token. */
export function describePropertyType(value: string | null): string {
  if (value === null || value.trim().length === 0) {
    return 'property';
  }
  return value.trim().replace(/[_-]+/g, ' ').toLowerCase();
}
