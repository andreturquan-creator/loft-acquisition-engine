import type { Database } from '../../../shared/index.js';
import type { Channel } from '../domain/channel.js';
import { templateCodeTaken, templateDataCorrupt } from '../domain/errors.js';
import {
  MessageTemplate,
  isTemplateStatus,
  type TemplateStatus,
} from '../domain/message-template.js';
import type {
  MessageTemplateRepository,
  TemplateListOptions,
} from '../application/ports/message-template-repository.js';
import {
  isUniqueViolation,
  toDate,
  toInteger,
  toNullableText,
  toText,
  type CorruptFactory,
} from './row-mapping.js';

const COLUMNS = `id, tenant_id, code, name, channel, status, subject, body, variables,
  provider_template_name, language, version, created_at, updated_at`;

interface TemplateRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly code: string;
  readonly name: string;
  readonly channel: string;
  readonly status: string;
  readonly subject: string | null;
  readonly body: string;
  readonly variables: unknown;
  readonly provider_template_name: string | null;
  readonly language: string;
  readonly version: number | string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

const corrupt: CorruptFactory = (field) => templateDataCorrupt(field);

function toChannel(value: unknown): Channel {
  const channel = toText(value, 'channel', corrupt);
  if (channel !== 'email' && channel !== 'sms' && channel !== 'whatsapp') {
    throw templateDataCorrupt('channel');
  }
  return channel;
}

function toStatus(value: unknown): TemplateStatus {
  const status = toText(value, 'status', corrupt);
  if (!isTemplateStatus(status)) {
    throw templateDataCorrupt('status');
  }
  return status;
}

function toVariables(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw templateDataCorrupt('variables');
  }
  return value as string[];
}

function mapRow(row: TemplateRow): MessageTemplate {
  return MessageTemplate.reconstitute({
    id: toText(row.id, 'id', corrupt),
    tenantId: toText(row.tenant_id, 'tenant_id', corrupt),
    code: toText(row.code, 'code', corrupt),
    name: toText(row.name, 'name', corrupt),
    channel: toChannel(row.channel),
    status: toStatus(row.status),
    subjectTemplate: toNullableText(row.subject, 'subject', corrupt),
    bodyTemplate: toText(row.body, 'body', corrupt),
    variables: toVariables(row.variables),
    providerTemplateName: toNullableText(
      row.provider_template_name,
      'provider_template_name',
      corrupt,
    ),
    language: toText(row.language, 'language', corrupt),
    version: toInteger(row.version, 'version', corrupt),
    createdAt: toDate(row.created_at, 'created_at', corrupt),
    updatedAt: toDate(row.updated_at, 'updated_at', corrupt),
  });
}

/**
 * PostgreSQL adapter for message templates.
 *
 * `(tenant_id, code)` is unique; a concurrent insert is translated into the
 * domain's `TEMPLATE_CODE_TAKEN` conflict rather than leaking a driver error to
 * the HTTP layer.
 */
export class PostgresMessageTemplateRepository implements MessageTemplateRepository {
  constructor(private readonly database: Database) {}

  async findById(tenantId: string, templateId: string): Promise<MessageTemplate | undefined> {
    const result = await this.database.query<TemplateRow>(
      `SELECT ${COLUMNS}
       FROM outreach.message_templates
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, templateId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  async findByCode(tenantId: string, code: string): Promise<MessageTemplate | undefined> {
    const result = await this.database.query<TemplateRow>(
      `SELECT ${COLUMNS}
       FROM outreach.message_templates
       WHERE tenant_id = $1 AND code = $2
       LIMIT 1`,
      [tenantId, code],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapRow(row);
  }

  async list(tenantId: string, options: TemplateListOptions): Promise<readonly MessageTemplate[]> {
    const conditions = ['tenant_id = $1'];
    const parameters: unknown[] = [tenantId];

    if (options.channel !== undefined) {
      parameters.push(options.channel);
      conditions.push(`channel = $${parameters.length}`);
    }
    if (options.status !== undefined) {
      parameters.push(options.status);
      conditions.push(`status = $${parameters.length}`);
    }
    parameters.push(options.limit);

    const result = await this.database.query<TemplateRow>(
      `SELECT ${COLUMNS}
       FROM outreach.message_templates
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC
       LIMIT $${parameters.length}`,
      parameters,
    );

    return result.rows.map(mapRow);
  }

  async insert(template: MessageTemplate): Promise<MessageTemplate> {
    const snapshot = template.toSnapshot();

    try {
      const result = await this.database.query<TemplateRow>(
        `INSERT INTO outreach.message_templates (
           id, tenant_id, code, name, channel, status, subject, body, variables,
           provider_template_name, language, version, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING ${COLUMNS}`,
        [
          snapshot.id,
          snapshot.tenantId,
          snapshot.code,
          snapshot.name,
          snapshot.channel,
          snapshot.status,
          snapshot.subjectTemplate,
          snapshot.bodyTemplate,
          [...snapshot.variables],
          snapshot.providerTemplateName,
          snapshot.language,
          snapshot.version,
          snapshot.createdAt,
          snapshot.updatedAt,
        ],
      );

      const row = result.rows[0];
      if (row === undefined) {
        throw templateDataCorrupt('insert');
      }
      return mapRow(row);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw templateCodeTaken(template.code);
      }
      throw error;
    }
  }

  async update(
    template: MessageTemplate,
    expectedVersion: number,
  ): Promise<MessageTemplate | undefined> {
    const snapshot = template.toSnapshot();

    const result = await this.database.query<TemplateRow>(
      `UPDATE outreach.message_templates
       SET name = $3,
           subject = $4,
           body = $5,
           variables = $6,
           provider_template_name = $7,
           language = $8,
           status = $9,
           version = $10,
           updated_at = $11
       WHERE id = $1 AND tenant_id = $2 AND version = $12
       RETURNING ${COLUMNS}`,
      [
        snapshot.id,
        snapshot.tenantId,
        snapshot.name,
        snapshot.subjectTemplate,
        snapshot.bodyTemplate,
        [...snapshot.variables],
        snapshot.providerTemplateName,
        snapshot.language,
        snapshot.status,
        snapshot.version,
        snapshot.updatedAt,
        expectedVersion,
      ],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapRow(row);
  }
}
