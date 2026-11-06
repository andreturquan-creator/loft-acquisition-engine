import {
  applyOptOutNotice,
  channelPolicy,
  sanitizeBody,
  sanitizeSubject,
  type Channel,
} from './channel.js';
import { invalidTemplateInput, templateArchived, templateDataCorrupt } from './errors.js';
import { isOutreachCode, isUuid } from './identifiers.js';
import {
  orderedVariables,
  parseTemplateVariables,
  renderTemplate,
  type RenderedVariable,
} from './rendering.js';

export const TEMPLATE_STATUSES = ['draft', 'active', 'archived'] as const;

export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

const TEMPLATE_NAME_MAX_LENGTH = 120;
const TEMPLATE_CODE_MAX_LENGTH = 64;
const WHATSAPP_TEMPLATE_NAME_PATTERN = /^[a-z0-9_]{1,512}$/;
const LANGUAGE_PATTERN = /^[a-z]{2}(?:_[A-Z]{2})?$/;
const DEFAULT_TEMPLATE_LANGUAGE = 'en';

export function isTemplateStatus(value: unknown): value is TemplateStatus {
  return typeof value === 'string' && (TEMPLATE_STATUSES as readonly string[]).includes(value);
}

export interface RenderedTemplate {
  readonly channel: Channel;
  readonly subject: string | null;
  readonly body: string;
  /** Ordered values, used as positional parameters for WhatsApp templates. */
  readonly variables: readonly RenderedVariable[];
}

export interface MessageTemplateSnapshot {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly name: string;
  readonly channel: Channel;
  readonly status: TemplateStatus;
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string;
  readonly variables: readonly string[];
  readonly providerTemplateName: string | null;
  readonly language: string;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CreateTemplateInput {
  readonly id: string;
  readonly tenantId: string;
  readonly code: string;
  readonly name: string;
  readonly channel: Channel;
  readonly subject?: string | null;
  readonly body: string;
  readonly providerTemplateName?: string | null;
  readonly language?: string;
  readonly status?: 'draft' | 'active';
  readonly now?: Date;
}

export interface ReviseTemplateInput {
  readonly name: string;
  readonly subject?: string | null;
  readonly body: string;
  readonly providerTemplateName?: string | null;
  readonly language?: string;
  readonly status?: 'draft' | 'active';
  readonly now?: Date;
}

interface NormalizedContent {
  readonly name: string;
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string;
  readonly variables: readonly string[];
  readonly providerTemplateName: string | null;
  readonly language: string;
}

function isValidDate(value: Date): boolean {
  return !Number.isNaN(value.getTime());
}

function copyDate(value: Date): Date {
  return new Date(value.getTime());
}

function normalizeCode(value: string): string {
  const code = value.trim().toLowerCase();
  if (code.length > TEMPLATE_CODE_MAX_LENGTH || !isOutreachCode(code)) {
    throw invalidTemplateInput(
      'code',
      'Template code must start with a letter and contain only a-z, 0-9, "_", "." or "-"',
    );
  }
  return code;
}

function normalizeName(value: string): string {
  const name = sanitizeSubject(value);
  if (name.length === 0 || name.length > TEMPLATE_NAME_MAX_LENGTH) {
    throw invalidTemplateInput(
      'name',
      `Template name must be between 1 and ${TEMPLATE_NAME_MAX_LENGTH} characters`,
    );
  }
  return name;
}

function normalizeLanguage(value: string | undefined): string {
  const language = (value ?? DEFAULT_TEMPLATE_LANGUAGE).trim();
  if (!LANGUAGE_PATTERN.test(language)) {
    throw invalidTemplateInput('language', 'language must look like en or en_GB');
  }
  return language;
}

function normalizeSubject(channel: Channel, value: string | null | undefined): string | null {
  const policy = channelPolicy(channel);
  if (!policy.allowsSubject) {
    if (value !== null && value !== undefined && value.trim().length > 0) {
      throw invalidTemplateInput('subject', `${channel} templates cannot have a subject`);
    }
    return null;
  }

  const subject = value === null || value === undefined ? '' : sanitizeSubject(value);
  if (policy.requiresSubject && subject.length === 0) {
    throw invalidTemplateInput('subject', 'email templates require a subject');
  }
  if (subject.length > policy.maxSubjectLength) {
    throw invalidTemplateInput(
      'subject',
      `Template subject must be at most ${policy.maxSubjectLength} characters`,
    );
  }
  return subject.length === 0 ? null : subject;
}

function normalizeProviderTemplateName(
  channel: Channel,
  value: string | null | undefined,
): string | null {
  const normalized = value === null || value === undefined ? '' : value.trim();

  if (!channelPolicy(channel).requiresProviderTemplate) {
    if (normalized.length > 0) {
      throw invalidTemplateInput(
        'providerTemplateName',
        `${channel} templates do not use a provider template name`,
      );
    }
    return null;
  }

  if (!WHATSAPP_TEMPLATE_NAME_PATTERN.test(normalized)) {
    throw invalidTemplateInput(
      'providerTemplateName',
      'WhatsApp templates require an approved template name such as loft_follow_up',
    );
  }
  return normalized;
}

function normalizeContent(
  channel: Channel,
  input: {
    readonly name: string;
    readonly subject?: string | null;
    readonly body: string;
    readonly providerTemplateName?: string | null;
    readonly language?: string;
  },
): NormalizedContent {
  const name = normalizeName(input.name);
  const subjectTemplate = normalizeSubject(channel, input.subject);

  const bodyTemplate = sanitizeBody(input.body);
  const policy = channelPolicy(channel);
  if (bodyTemplate.length === 0) {
    throw invalidTemplateInput('body', 'Template body is required');
  }

  // Validate the largest body the template can produce, including the opt-out
  // notice the aggregate appends, so a render can never exceed the ceiling.
  const reserved = applyOptOutNotice(channel, bodyTemplate).length;
  if (reserved > policy.maxBodyLength) {
    throw invalidTemplateInput(
      'body',
      `Template body must be at most ${policy.maxBodyLength} characters including the opt-out notice`,
    );
  }

  const variables = parseTemplateVariables(subjectTemplate, bodyTemplate);

  return {
    name,
    subjectTemplate,
    bodyTemplate,
    variables,
    providerTemplateName: normalizeProviderTemplateName(channel, input.providerTemplateName),
    language: normalizeLanguage(input.language),
  };
}

function requireUuid(value: string, field: string, dataCorrupt: boolean): void {
  if (!isUuid(value)) {
    if (dataCorrupt) {
      throw templateDataCorrupt(field);
    }
    throw invalidTemplateInput(field, `${field} must be a UUID`);
  }
}

/**
 * Tenant-owned, versioned message template.
 *
 * A template is immutable once archived, and every content change creates a new
 * version so a sent message can be traced back to the exact wording and
 * provider template that produced it. The aggregate owns the channel's
 * formatting and compliance rules; the repository only stores the result.
 */
export class MessageTemplate {
  private constructor(private readonly snapshot: MessageTemplateSnapshot) {}

  static create(input: CreateTemplateInput): MessageTemplate {
    requireUuid(input.id, 'id', false);
    requireUuid(input.tenantId, 'tenantId', false);

    const code = normalizeCode(input.code);
    const content = normalizeContent(input.channel, input);
    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalidTemplateInput('updatedAt', 'Template timestamp is invalid');
    }

    return new MessageTemplate({
      id: input.id,
      tenantId: input.tenantId,
      code,
      name: content.name,
      channel: input.channel,
      status: input.status ?? 'active',
      subjectTemplate: content.subjectTemplate,
      bodyTemplate: content.bodyTemplate,
      variables: content.variables,
      providerTemplateName: content.providerTemplateName,
      language: content.language,
      version: 1,
      createdAt: copyDate(now),
      updatedAt: copyDate(now),
    });
  }

  static reconstitute(snapshot: MessageTemplateSnapshot): MessageTemplate {
    requireUuid(snapshot.id, 'id', true);
    requireUuid(snapshot.tenantId, 'tenant_id', true);

    if (!isOutreachCode(snapshot.code)) {
      throw templateDataCorrupt('code');
    }
    if (
      snapshot.name.length === 0 ||
      snapshot.name.length > TEMPLATE_NAME_MAX_LENGTH ||
      snapshot.name !== sanitizeSubject(snapshot.name)
    ) {
      throw templateDataCorrupt('name');
    }
    if (!isTemplateStatus(snapshot.status)) {
      throw templateDataCorrupt('status');
    }
    if (!Number.isSafeInteger(snapshot.version) || snapshot.version < 1) {
      throw templateDataCorrupt('version');
    }
    if (!isValidDate(snapshot.createdAt) || !isValidDate(snapshot.updatedAt)) {
      throw templateDataCorrupt('timestamp');
    }
    if (snapshot.updatedAt.getTime() < snapshot.createdAt.getTime()) {
      throw templateDataCorrupt('updated_at');
    }

    const policy = channelPolicy(snapshot.channel);
    const body = sanitizeBody(snapshot.bodyTemplate);
    if (body.length === 0 || body !== snapshot.bodyTemplate) {
      throw templateDataCorrupt('body');
    }
    if (applyOptOutNotice(snapshot.channel, body).length > policy.maxBodyLength) {
      throw templateDataCorrupt('body');
    }

    const subject =
      snapshot.subjectTemplate === null ? null : sanitizeSubject(snapshot.subjectTemplate);
    if (subject !== snapshot.subjectTemplate) {
      throw templateDataCorrupt('subject');
    }
    if (policy.requiresSubject && subject === null) {
      throw templateDataCorrupt('subject');
    }
    if (!policy.allowsSubject && subject !== null) {
      throw templateDataCorrupt('subject');
    }

    const providerTemplateName = snapshot.providerTemplateName;
    if (policy.requiresProviderTemplate) {
      if (
        providerTemplateName === null ||
        !WHATSAPP_TEMPLATE_NAME_PATTERN.test(providerTemplateName)
      ) {
        throw templateDataCorrupt('provider_template_name');
      }
    } else if (providerTemplateName !== null) {
      throw templateDataCorrupt('provider_template_name');
    }
    if (!LANGUAGE_PATTERN.test(snapshot.language)) {
      throw templateDataCorrupt('language');
    }

    const variables = parseTemplateVariables(subject, body);
    if (
      variables.length !== snapshot.variables.length ||
      variables.some((name, index) => name !== snapshot.variables[index])
    ) {
      throw templateDataCorrupt('variables');
    }

    return new MessageTemplate({
      ...snapshot,
      subjectTemplate: subject,
      bodyTemplate: body,
      variables: [...variables],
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

  get code(): string {
    return this.snapshot.code;
  }

  get name(): string {
    return this.snapshot.name;
  }

  get channel(): Channel {
    return this.snapshot.channel;
  }

  get status(): TemplateStatus {
    return this.snapshot.status;
  }

  get subjectTemplate(): string | null {
    return this.snapshot.subjectTemplate;
  }

  get bodyTemplate(): string {
    return this.snapshot.bodyTemplate;
  }

  get variables(): readonly string[] {
    return [...this.snapshot.variables];
  }

  get providerTemplateName(): string | null {
    return this.snapshot.providerTemplateName;
  }

  get language(): string {
    return this.snapshot.language;
  }

  get version(): number {
    return this.snapshot.version;
  }

  get createdAt(): Date {
    return copyDate(this.snapshot.createdAt);
  }

  get updatedAt(): Date {
    return copyDate(this.snapshot.updatedAt);
  }

  isSendable(): boolean {
    return this.snapshot.status === 'active';
  }

  /** Returns a new version; the receiver keeps the old one for in-flight sends. */
  revise(input: ReviseTemplateInput): MessageTemplate {
    if (this.snapshot.status === 'archived') {
      throw templateArchived();
    }

    const content = normalizeContent(this.snapshot.channel, input);
    const now = input.now ?? new Date();
    if (!isValidDate(now)) {
      throw invalidTemplateInput('updatedAt', 'Template timestamp is invalid');
    }

    return new MessageTemplate({
      ...this.snapshot,
      name: content.name,
      subjectTemplate: content.subjectTemplate,
      bodyTemplate: content.bodyTemplate,
      variables: content.variables,
      providerTemplateName: content.providerTemplateName,
      language: content.language,
      status: input.status ?? this.snapshot.status,
      version: this.snapshot.version + 1,
      updatedAt: copyDate(now),
    });
  }

  archive(now: Date = new Date()): MessageTemplate {
    if (this.snapshot.status === 'archived') {
      return this;
    }
    if (!isValidDate(now)) {
      throw invalidTemplateInput('updatedAt', 'Template timestamp is invalid');
    }

    return new MessageTemplate({
      ...this.snapshot,
      status: 'archived',
      version: this.snapshot.version + 1,
      updatedAt: copyDate(now),
    });
  }

  /**
   * Produces the exact text that will be sent. The opt-out notice is appended
   * here so a template author cannot accidentally omit it.
   */
  render(values: Readonly<Record<string, string>>): RenderedTemplate {
    const body = applyOptOutNotice(
      this.snapshot.channel,
      renderTemplate(this.snapshot.bodyTemplate, values, 'bodyTemplate'),
    );
    const subject =
      this.snapshot.subjectTemplate === null
        ? null
        : sanitizeSubject(renderTemplate(this.snapshot.subjectTemplate, values, 'subjectTemplate'));

    const policy = channelPolicy(this.snapshot.channel);
    if (body.length > policy.maxBodyLength) {
      throw invalidTemplateInput(
        'body',
        `Rendered body exceeds ${policy.maxBodyLength} characters for ${this.snapshot.channel}`,
      );
    }
    if (subject !== null && subject.length > policy.maxSubjectLength) {
      throw invalidTemplateInput(
        'subject',
        `Rendered subject exceeds ${policy.maxSubjectLength} characters`,
      );
    }

    return {
      channel: this.snapshot.channel,
      subject,
      body,
      variables: orderedVariables(this.snapshot.variables, values, 'bodyTemplate'),
    };
  }

  toSnapshot(): MessageTemplateSnapshot {
    return {
      ...this.snapshot,
      variables: [...this.snapshot.variables],
      createdAt: copyDate(this.snapshot.createdAt),
      updatedAt: copyDate(this.snapshot.updatedAt),
    };
  }
}
