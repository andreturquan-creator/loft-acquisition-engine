import { AppError } from '../../../shared/index.js';
import { isUuid } from './identifiers.js';

export const LEAD_SOURCES = ['facebook', 'website', 'manual'] as const;

export type LeadSource = (typeof LEAD_SOURCES)[number];

export const LEAD_STATUSES = [
  'new',
  'contact_attempted',
  'qualified',
  'unqualified',
  'converted',
  'archived',
] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const LEAD_WARMTH_LEVELS = ['hot', 'warm', 'cool', 'cold'] as const;

export type LeadWarmth = (typeof LEAD_WARMTH_LEVELS)[number];

const WARMTH_RANK: Readonly<Record<LeadWarmth, number>> = {
  hot: 4,
  warm: 3,
  cool: 2,
  cold: 1,
};

const LEAD_NAME_MAX_LENGTH = 160;
const LEAD_EMAIL_MAX_LENGTH = 254;
const LEAD_PHONE_MAX_LENGTH = 20;
const LEAD_POSTCODE_MAX_LENGTH = 10;
const LEAD_MESSAGE_MAX_LENGTH = 2_000;
const LEAD_PROPERTY_TYPE_MAX_LENGTH = 80;
const LEAD_EXTERNAL_REF_MAX_LENGTH = 255;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_PATTERN = /^\+?[1-9]\d{7,14}$/;
const UK_POSTCODE_PATTERN = /^[A-Z]{1,2}\d[A-Z\d]?\s\d[A-Z]{2}$/;

/**
 * Status machine. Terminal states (`archived`) have no outgoing edge, and a
 * converted lead can never move back to a working state because outreach may
 * already have been scheduled from it.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<LeadStatus, readonly LeadStatus[]>> = {
  new: ['contact_attempted', 'qualified', 'unqualified', 'archived'],
  contact_attempted: ['qualified', 'unqualified', 'archived'],
  qualified: ['converted', 'archived'],
  unqualified: ['archived'],
  converted: ['archived'],
  archived: [],
};

export interface LeadContactInput {
  readonly fullName?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly postcode?: string | null;
}

export interface LeadFormInput {
  readonly formId?: string | null;
  readonly campaignId?: string | null;
  readonly adId?: string | null;
  readonly propertyType?: string | null;
  readonly message?: string | null;
}

export interface CaptureLeadInput {
  readonly id: string;
  readonly tenantId: string;
  readonly adAccountId?: string | null;
  readonly source: LeadSource;
  readonly externalLeadId: string;
  readonly contact: LeadContactInput;
  readonly form?: LeadFormInput;
  readonly rawPayload?: Readonly<Record<string, unknown>>;
  readonly capturedAt: Date;
  readonly now?: Date;
}

export interface LeadSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly adAccountId: string | null;
  readonly source: LeadSource;
  readonly externalLeadId: string;
  readonly formId: string | null;
  readonly campaignId: string | null;
  readonly adId: string | null;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly message: string | null;
  readonly status: LeadStatus;
  readonly warmth: LeadWarmth;
  readonly rawPayload: Readonly<Record<string, unknown>>;
  readonly capturedAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function isLeadSource(value: unknown): value is LeadSource {
  return typeof value === 'string' && (LEAD_SOURCES as readonly string[]).includes(value);
}

export function isLeadStatus(value: unknown): value is LeadStatus {
  return typeof value === 'string' && (LEAD_STATUSES as readonly string[]).includes(value);
}

export function isLeadWarmth(value: unknown): value is LeadWarmth {
  return typeof value === 'string' && (LEAD_WARMTH_LEVELS as readonly string[]).includes(value);
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function invalidLead(code: string, message: string, field: string, statusCode = 400): AppError {
  return new AppError(message, {
    statusCode,
    code,
    details: { field },
  });
}

function leadDataCorruption(field: string): AppError {
  return invalidLead('LEAD_DATA_CORRUPT', `Stored lead has an invalid ${field}`, field, 500);
}

function leadArchived(): AppError {
  return new AppError('An archived lead cannot be modified', {
    statusCode: 409,
    code: 'LEAD_ARCHIVED',
  });
}

function invalidTransition(from: LeadStatus, to: LeadStatus): AppError {
  return new AppError(`A lead cannot move from ${from} to ${to}`, {
    statusCode: 409,
    code: 'INVALID_LEAD_TRANSITION',
    details: { from, to },
  });
}

function normalizeOptionalText(
  value: string | null | undefined,
  field: string,
  maxLength: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return null;
  }
  if (normalized.length > maxLength) {
    throw invalidLead(
      'INVALID_LEAD_FIELD',
      `Lead ${field} must be at most ${maxLength} characters`,
      field,
    );
  }

  return normalized;
}

function normalizeRequiredText(
  value: string | null | undefined,
  field: string,
  maxLength: number,
): string {
  const normalized = normalizeOptionalText(value, field, maxLength);
  if (normalized === null) {
    throw invalidLead('INVALID_LEAD_FIELD', `Lead ${field} is required`, field);
  }
  return normalized;
}

function normalizeEmail(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalText(value, 'email', LEAD_EMAIL_MAX_LENGTH);
  if (normalized === null) {
    return null;
  }

  const email = normalized.toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw invalidLead('INVALID_LEAD_CONTACT', 'Lead email must be a valid email address', 'email');
  }
  return email;
}

function normalizePhone(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  let compact = value.trim().replace(/[\s().-]/g, '');
  if (compact.length === 0) {
    return null;
  }
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  }
  if (compact.length > LEAD_PHONE_MAX_LENGTH || !PHONE_PATTERN.test(compact)) {
    throw invalidLead(
      'INVALID_LEAD_CONTACT',
      'Lead phone must be an international number such as +447700900123',
      'phone',
    );
  }
  return compact;
}

function normalizePostcode(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  const compact = value.trim().toUpperCase().replace(/\s+/g, '');
  if (compact.length === 0) {
    return null;
  }
  if (compact.length > LEAD_POSTCODE_MAX_LENGTH) {
    throw invalidLead('INVALID_LEAD_CONTACT', 'Lead postcode is too long', 'postcode');
  }

  // UK postcodes end with a three-character inward code; store the canonical
  // single-space form so downstream matching and sorting stay stable.
  const withSpace = `${compact.slice(0, -3)} ${compact.slice(-3)}`;
  if (!UK_POSTCODE_PATTERN.test(withSpace)) {
    throw invalidLead(
      'INVALID_LEAD_CONTACT',
      'Lead postcode must be a valid UK postcode',
      'postcode',
    );
  }
  return withSpace;
}

/**
 * Warmth is derived from the lead form, never from a guessed score: a callback
 * number plus a written brief is the strongest intent signal available before
 * the AI engine grades the lead.
 */
function deriveWarmth(phone: string | null, message: string | null): LeadWarmth {
  if (phone !== null && message !== null) {
    return 'hot';
  }
  if (phone !== null || message !== null) {
    return 'warm';
  }
  return 'cool';
}

function atLeastWarmth(current: LeadWarmth, minimum: LeadWarmth): LeadWarmth {
  return WARMTH_RANK[current] >= WARMTH_RANK[minimum] ? current : minimum;
}

function assertStoredText(value: string | null, field: string, maxLength: number): void {
  if (value !== null && (value.length === 0 || value.length > maxLength)) {
    throw leadDataCorruption(field);
  }
}

/**
 * Lead aggregate for a homeowner enquiry captured from a marketing channel.
 *
 * The aggregate owns the invariant that a lead is only actionable when it has a
 * verified email or phone number, and that status transitions follow the
 * documented state machine. Identity and timestamps are supplied by the caller
 * so the domain stays deterministic in tests.
 */
export class Lead {
  private constructor(private readonly snapshot: LeadSnapshot) {}

  static capture(input: CaptureLeadInput): Lead {
    if (!isUuid(input.id)) {
      throw invalidLead('INVALID_LEAD_ID', 'Lead id must be a UUID', 'id');
    }
    if (!isUuid(input.tenantId)) {
      throw invalidLead('INVALID_TENANT_ID', 'Tenant id must be a UUID', 'tenantId');
    }
    if (
      input.adAccountId !== null &&
      input.adAccountId !== undefined &&
      !isUuid(input.adAccountId)
    ) {
      throw invalidLead('INVALID_AD_ACCOUNT_ID', 'Ad account id must be a UUID', 'adAccountId');
    }
    if (!isLeadSource(input.source)) {
      throw invalidLead('INVALID_LEAD_SOURCE', 'Lead source is not supported', 'source');
    }

    const externalLeadId = normalizeRequiredText(
      input.externalLeadId,
      'externalLeadId',
      LEAD_EXTERNAL_REF_MAX_LENGTH,
    );
    const email = normalizeEmail(input.contact.email);
    const phone = normalizePhone(input.contact.phone);
    if (email === null && phone === null) {
      throw invalidLead(
        'INVALID_LEAD_CONTACT',
        'A lead requires at least one of email or phone',
        'contact',
      );
    }

    if (!isValidDate(input.capturedAt)) {
      throw invalidLead('INVALID_LEAD_TIMESTAMP', 'Lead capture time is invalid', 'capturedAt');
    }

    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalidLead('INVALID_LEAD_TIMESTAMP', 'Lead timestamp is invalid', 'updatedAt');
    }

    const message = normalizeOptionalText(input.form?.message, 'message', LEAD_MESSAGE_MAX_LENGTH);

    return new Lead({
      id: input.id,
      tenantId: input.tenantId,
      adAccountId: input.adAccountId ?? null,
      source: input.source,
      externalLeadId,
      formId: normalizeOptionalText(input.form?.formId, 'formId', LEAD_EXTERNAL_REF_MAX_LENGTH),
      campaignId: normalizeOptionalText(
        input.form?.campaignId,
        'campaignId',
        LEAD_EXTERNAL_REF_MAX_LENGTH,
      ),
      adId: normalizeOptionalText(input.form?.adId, 'adId', LEAD_EXTERNAL_REF_MAX_LENGTH),
      fullName: normalizeOptionalText(input.contact.fullName, 'fullName', LEAD_NAME_MAX_LENGTH),
      email,
      phone,
      postcode: normalizePostcode(input.contact.postcode),
      propertyType: normalizeOptionalText(
        input.form?.propertyType,
        'propertyType',
        LEAD_PROPERTY_TYPE_MAX_LENGTH,
      ),
      message,
      status: 'new',
      warmth: deriveWarmth(phone, message),
      rawPayload: input.rawPayload ?? {},
      capturedAt: copyDate(input.capturedAt),
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: LeadSnapshot): Lead {
    if (!isUuid(snapshot.id)) {
      throw leadDataCorruption('id');
    }
    if (!isUuid(snapshot.tenantId)) {
      throw leadDataCorruption('tenant_id');
    }
    if (snapshot.adAccountId !== null && !isUuid(snapshot.adAccountId)) {
      throw leadDataCorruption('ad_account_id');
    }
    if (!isLeadSource(snapshot.source)) {
      throw leadDataCorruption('source');
    }
    if (!isLeadStatus(snapshot.status)) {
      throw leadDataCorruption('status');
    }
    if (!isLeadWarmth(snapshot.warmth)) {
      throw leadDataCorruption('warmth');
    }

    assertStoredText(snapshot.externalLeadId, 'external_lead_id', LEAD_EXTERNAL_REF_MAX_LENGTH);
    assertStoredText(snapshot.formId, 'form_id', LEAD_EXTERNAL_REF_MAX_LENGTH);
    assertStoredText(snapshot.campaignId, 'campaign_id', LEAD_EXTERNAL_REF_MAX_LENGTH);
    assertStoredText(snapshot.adId, 'ad_id', LEAD_EXTERNAL_REF_MAX_LENGTH);
    assertStoredText(snapshot.fullName, 'full_name', LEAD_NAME_MAX_LENGTH);
    assertStoredText(snapshot.email, 'email', LEAD_EMAIL_MAX_LENGTH);
    assertStoredText(snapshot.phone, 'phone', LEAD_PHONE_MAX_LENGTH);
    assertStoredText(snapshot.postcode, 'postcode', LEAD_POSTCODE_MAX_LENGTH);
    assertStoredText(snapshot.propertyType, 'property_type', LEAD_PROPERTY_TYPE_MAX_LENGTH);
    assertStoredText(snapshot.message, 'message', LEAD_MESSAGE_MAX_LENGTH);

    if (snapshot.email === null && snapshot.phone === null) {
      throw leadDataCorruption('contact');
    }
    if (snapshot.email !== null && !EMAIL_PATTERN.test(snapshot.email)) {
      throw leadDataCorruption('email');
    }
    if (snapshot.phone !== null && !PHONE_PATTERN.test(snapshot.phone)) {
      throw leadDataCorruption('phone');
    }
    if (snapshot.postcode !== null && !UK_POSTCODE_PATTERN.test(snapshot.postcode)) {
      throw leadDataCorruption('postcode');
    }
    if (!isValidDate(snapshot.capturedAt)) {
      throw leadDataCorruption('captured_at');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw leadDataCorruption('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw leadDataCorruption('updated_at');
    }

    return new Lead({
      ...snapshot,
      capturedAt: copyDate(snapshot.capturedAt),
      createdAt: copyDate(snapshot.createdAt),
      updatedAt: copyDate(snapshot.updatedAt),
    });
  }

  get id(): string {
    return this.snapshot.id;
  }

  get tenantId(): string {
    return this.snapshot.tenantId;
  }

  get adAccountId(): string | null {
    return this.snapshot.adAccountId;
  }

  get source(): LeadSource {
    return this.snapshot.source;
  }

  get externalLeadId(): string {
    return this.snapshot.externalLeadId;
  }

  get formId(): string | null {
    return this.snapshot.formId;
  }

  get campaignId(): string | null {
    return this.snapshot.campaignId;
  }

  get adId(): string | null {
    return this.snapshot.adId;
  }

  get fullName(): string | null {
    return this.snapshot.fullName;
  }

  get email(): string | null {
    return this.snapshot.email;
  }

  get phone(): string | null {
    return this.snapshot.phone;
  }

  get postcode(): string | null {
    return this.snapshot.postcode;
  }

  get propertyType(): string | null {
    return this.snapshot.propertyType;
  }

  get message(): string | null {
    return this.snapshot.message;
  }

  get status(): LeadStatus {
    return this.snapshot.status;
  }

  get warmth(): LeadWarmth {
    return this.snapshot.warmth;
  }

  get rawPayload(): Readonly<Record<string, unknown>> {
    return { ...this.snapshot.rawPayload };
  }

  get capturedAt(): Date {
    return copyDate(this.snapshot.capturedAt);
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isContactable(): boolean {
    return this.snapshot.email !== null || this.snapshot.phone !== null;
  }

  isTerminal(): boolean {
    return this.snapshot.status === 'archived';
  }

  toSnapshot(): LeadSnapshot {
    return {
      ...this.snapshot,
      rawPayload: { ...this.snapshot.rawPayload },
      capturedAt: copyDate(this.snapshot.capturedAt),
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }

  markContactAttempted(now: Date = new Date()): Lead {
    return this.transition('contact_attempted', now);
  }

  /**
   * Qualifies the lead for outreach. Warmth is raised to at least `warm` so a
   * qualified lead is never stranded in the cold bucket.
   */
  qualify(now: Date = new Date()): Lead {
    return this.transition('qualified', now, atLeastWarmth(this.snapshot.warmth, 'warm'));
  }

  disqualify(now: Date = new Date()): Lead {
    return this.transition('unqualified', now, 'cold');
  }

  convert(now: Date = new Date()): Lead {
    return this.transition('converted', now);
  }

  archive(now: Date = new Date()): Lead {
    if (this.snapshot.status === 'archived') {
      return this;
    }
    return this.transition('archived', now);
  }

  private transition(
    status: LeadStatus,
    now: Date,
    warmth: LeadWarmth = this.snapshot.warmth,
  ): Lead {
    if (this.snapshot.status === 'archived') {
      throw leadArchived();
    }
    if (!ALLOWED_TRANSITIONS[this.snapshot.status].includes(status)) {
      throw invalidTransition(this.snapshot.status, status);
    }
    if (!isValidDate(now)) {
      throw invalidLead('INVALID_LEAD_TIMESTAMP', 'Lead timestamp is invalid', 'updatedAt');
    }

    return new Lead({
      ...this.snapshot,
      status,
      warmth,
      updatedAt: copyDate(now),
    });
  }
}
