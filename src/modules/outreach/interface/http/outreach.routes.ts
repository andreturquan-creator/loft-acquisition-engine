import { Router, raw, type Request } from 'express';
import { z } from 'zod';
import {
  AppError,
  PERMISSIONS,
  authenticatedTenantId,
  permitAllGuards,
  routeParam,
  type Logger,
  type RequestAuthorizationGuards,
} from '../../../../shared/index.js';
import type { OutreachService } from '../../application/outreach-service.js';
import type { CreateSequenceStepCommand } from '../../application/commands/sequence-commands.js';
import type { MessagingGateway } from '../../application/ports/messaging-gateway.js';
import { CHANNELS } from '../../domain/channel.js';
import { DELIVERY_STATES } from '../../domain/outbound-message.js';
import { TEMPLATE_STATUSES } from '../../domain/message-template.js';
import { SEQUENCE_STATUSES } from '../../domain/sequence.js';
import { invalidWebhookSignature } from '../../domain/errors.js';
import type {
  DeliveryWebhookView,
  DispatchSummaryView,
  MessageTemplateView,
  OutboundMessageView,
  SequenceView,
} from '../../application/views.js';

const TemplateIdSchema = z.string().uuid();
const SequenceIdSchema = z.string().uuid();
const LeadIdSchema = z.string().uuid();
const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

const TimestampSchema = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be an ISO-8601 timestamp');

const TemplateCreateBody = z
  .object({
    code: z.string().trim().min(2).max(64),
    name: z.string().trim().min(1).max(120),
    channel: z.enum(CHANNELS),
    subject: z.string().trim().max(200).nullish(),
    body: z.string().min(1).max(20_000),
    providerTemplateName: z.string().trim().min(1).max(512).nullish(),
    language: z.string().trim().max(16).optional(),
    status: z.enum(['draft', 'active']).optional(),
  })
  .strict();

const TemplateUpdateBody = TemplateCreateBody.omit({ code: true })
  .extend({
    expectedVersion: z.number().int().min(1).max(2_147_483_646),
  })
  .strict();

const SendingWindowBody = z
  .object({
    startMinute: z.number().int().min(0).max(1439),
    endMinute: z.number().int().min(0).max(1439),
    timeZone: z.string().trim().min(1).max(64),
  })
  .strict();

const TriggerBody = z
  .object({
    minWarmth: z.enum(['hot', 'warm', 'cool', 'cold']).nullish(),
    minQualification: z.enum(['qualified', 'nurture', 'disqualified']).nullish(),
  })
  .strict();

const SequenceStepBody = z
  .object({
    channel: z.enum(CHANNELS),
    templateId: z.string().uuid(),
    delayMinutes: z.number().int().min(0).max(10_080),
  })
  .strict();

const SequenceCreateBody = z
  .object({
    code: z.string().trim().min(2).max(64),
    name: z.string().trim().min(1).max(120),
    steps: z.array(SequenceStepBody).min(1).max(10),
    dailyLimit: z.number().int().min(1).max(500).optional(),
    sendingWindow: SendingWindowBody.optional(),
    trigger: TriggerBody.optional(),
    status: z.enum(['draft', 'active']).optional(),
  })
  .strict();

const SequenceStatusBody = z
  .object({
    action: z.enum(['activate', 'pause', 'archive']),
  })
  .strict();

const FollowUpBody = z
  .object({
    templateId: z.string().uuid().nullish(),
    channel: z.enum(CHANNELS).nullish(),
    subject: z.string().trim().max(200).nullish(),
    body: z.string().max(20_000).nullish(),
    variables: z.record(z.string(), z.string()).optional(),
    scheduledFor: TimestampSchema.nullish(),
  })
  .strict();

const TemplateListQuery = z
  .object({
    channel: z.enum(CHANNELS).optional(),
    status: z.enum(TEMPLATE_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

const SequenceListQuery = z
  .object({
    status: z.enum(SEQUENCE_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

const MessageListQuery = z
  .object({
    status: z.enum(DELIVERY_STATES).optional(),
    leadId: z.string().uuid().optional(),
    sequenceId: z.string().uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

const DispatchBody = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export interface OutreachRouterDependencies {
  readonly service: OutreachService;
  readonly gateway: MessagingGateway;
  readonly logger: Logger;
  readonly guards?: RequestAuthorizationGuards;
}

function parseIdentifier(
  schema: z.ZodType<string>,
  value: unknown,
  field: string,
  code: string,
): string {
  const parsed = schema.safeParse(typeof value === 'string' ? value : undefined);
  if (!parsed.success) {
    throw new AppError(`${field} must be a UUID`, {
      statusCode: 400,
      code,
      details: { field },
    });
  }
  return parsed.data;
}

function parseIdempotencyKey(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = IdempotencyKeySchema.safeParse(value);
  if (!parsed.success) {
    throw new AppError('Idempotency-Key must be 1-128 URL-safe characters', {
      statusCode: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
      details: { field: 'idempotencyKey' },
    });
  }
  return parsed.data;
}

function toTemplateJson(template: MessageTemplateView): Record<string, unknown> {
  return {
    id: template.id,
    tenantId: template.tenantId,
    code: template.code,
    name: template.name,
    channel: template.channel,
    status: template.status,
    subject: template.subject,
    body: template.body,
    variables: template.variables,
    providerTemplateName: template.providerTemplateName,
    language: template.language,
    version: template.version,
    createdAt: template.createdAt.toISOString(),
    updatedAt: template.updatedAt.toISOString(),
  };
}

function toSequenceJson(sequence: SequenceView): Record<string, unknown> {
  return {
    id: sequence.id,
    tenantId: sequence.tenantId,
    code: sequence.code,
    name: sequence.name,
    status: sequence.status,
    dailyLimit: sequence.dailyLimit,
    sendingWindow: sequence.sendingWindow,
    trigger: sequence.trigger,
    steps: sequence.steps,
    createdAt: sequence.createdAt.toISOString(),
    updatedAt: sequence.updatedAt.toISOString(),
  };
}

function toMessageJson(message: OutboundMessageView): Record<string, unknown> {
  return {
    id: message.id,
    tenantId: message.tenantId,
    leadId: message.leadId,
    channel: message.channel,
    recipient: message.recipient,
    subject: message.subject,
    body: message.body,
    status: message.status,
    templateId: message.templateId,
    sequenceId: message.sequenceId,
    sequenceStep: message.sequenceStep,
    provider: message.provider,
    providerMessageId: message.providerMessageId,
    attempts: message.attempts,
    maxAttempts: message.maxAttempts,
    scheduledFor: message.scheduledFor.toISOString(),
    nextAttemptAt: message.nextAttemptAt?.toISOString() ?? null,
    failureCode: message.failureCode,
    failureReason: message.failureReason,
    sentAt: message.sentAt?.toISOString() ?? null,
    deliveredAt: message.deliveredAt?.toISOString() ?? null,
    failedAt: message.failedAt?.toISOString() ?? null,
    repliedAt: message.repliedAt?.toISOString() ?? null,
    createdAt: message.createdAt.toISOString(),
    updatedAt: message.updatedAt.toISOString(),
  };
}

function toDispatchJson(summary: DispatchSummaryView): Record<string, unknown> {
  return { ...summary };
}

function toWebhookJson(view: DeliveryWebhookView): Record<string, unknown> {
  return { received: true, ...view };
}

function headerMap(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    result[key.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  }
  return result;
}

function queryValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return undefined;
}

/**
 * Outreach HTTP adapter.
 *
 * Tenant ids come from the authenticated principal. Reads require
 * `outreach:read`; creating or changing templates, cadences and manual
 * follow-ups requires `outreach:manage`; a dispatch tick additionally requires
 * `outreach:dispatch`. Provider webhooks stay public because each adapter
 * verifies its own signature. Every handler delegates to an application use
 * case; no SQL, aggregate or provider client is reachable from here.
 */
export function createOutreachRouter(dependencies: OutreachRouterDependencies): Router {
  const { service, gateway, logger, guards = permitAllGuards } = dependencies;
  const router = Router();
  const read = guards.authorize(PERMISSIONS.outreachRead);
  const manage = guards.authorize(PERMISSIONS.outreachManage);
  const dispatch = guards.authorize(PERMISSIONS.outreachDispatch);

  const tenantOf = (request: Request): string => authenticatedTenantId(request);
  const templateOf = (value: unknown): string =>
    parseIdentifier(TemplateIdSchema, value, 'templateId', 'INVALID_TEMPLATE_ID');
  const sequenceOf = (value: unknown): string =>
    parseIdentifier(SequenceIdSchema, value, 'sequenceId', 'INVALID_SEQUENCE_ID');
  const leadOf = (value: unknown): string =>
    parseIdentifier(LeadIdSchema, value, 'leadId', 'INVALID_LEAD_ID');

  router.get('/status', (_request, response) => {
    response.status(200).json({ module: 'outreach', status: 'loaded' });
  });

  router.post('/tenants/:tenantId/templates', manage, async (request, response) => {
    const tenantId = tenantOf(request);
    const body = TemplateCreateBody.parse(request.body as unknown);

    const template = await service.createTemplate(tenantId, {
      code: body.code,
      name: body.name,
      channel: body.channel,
      body: body.body,
      ...(body.subject === undefined ? {} : { subject: body.subject }),
      ...(body.providerTemplateName === undefined
        ? {}
        : { providerTemplateName: body.providerTemplateName }),
      ...(body.language === undefined ? {} : { language: body.language }),
      ...(body.status === undefined ? {} : { status: body.status }),
    });

    response
      .status(201)
      .location(`${request.baseUrl}/tenants/${tenantId}/templates/${template.id}`)
      .json({ template: toTemplateJson(template) });
  });

  router.get('/tenants/:tenantId/templates', read, async (request, response) => {
    const tenantId = tenantOf(request);
    const query = TemplateListQuery.parse(request.query);
    const templates = await service.listTemplates(tenantId, {
      ...(query.channel === undefined ? {} : { channel: query.channel }),
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });

    response.status(200).json({ templates: templates.map(toTemplateJson) });
  });

  router.get('/tenants/:tenantId/templates/:templateId', read, async (request, response) => {
    const tenantId = tenantOf(request);
    const templateId = templateOf(request.params.templateId);
    const template = await service.getTemplate(tenantId, templateId);

    response.status(200).json({ template: toTemplateJson(template) });
  });

  router.put('/tenants/:tenantId/templates/:templateId', manage, async (request, response) => {
    const tenantId = tenantOf(request);
    const templateId = templateOf(request.params.templateId);
    const body = TemplateUpdateBody.parse(request.body as unknown);

    const template = await service.updateTemplate(tenantId, templateId, {
      expectedVersion: body.expectedVersion,
      name: body.name,
      body: body.body,
      ...(body.subject === undefined ? {} : { subject: body.subject }),
      ...(body.providerTemplateName === undefined
        ? {}
        : { providerTemplateName: body.providerTemplateName }),
      ...(body.language === undefined ? {} : { language: body.language }),
      ...(body.status === undefined ? {} : { status: body.status }),
    });

    response.status(200).json({ template: toTemplateJson(template) });
  });

  router.delete('/tenants/:tenantId/templates/:templateId', manage, async (request, response) => {
    const tenantId = tenantOf(request);
    const templateId = templateOf(request.params.templateId);
    const template = await service.archiveTemplate(tenantId, templateId);

    response.status(200).json({ template: toTemplateJson(template) });
  });

  router.post('/tenants/:tenantId/sequences', manage, async (request, response) => {
    const tenantId = tenantOf(request);
    const body = SequenceCreateBody.parse(request.body as unknown);

    const steps: CreateSequenceStepCommand[] = body.steps.map((step) => ({
      channel: step.channel,
      templateId: step.templateId,
      delayMinutes: step.delayMinutes,
    }));

    const sequence = await service.createSequence(tenantId, {
      code: body.code,
      name: body.name,
      steps,
      ...(body.dailyLimit === undefined ? {} : { dailyLimit: body.dailyLimit }),
      ...(body.sendingWindow === undefined
        ? {}
        : {
            sendingWindow: {
              startMinute: body.sendingWindow.startMinute,
              endMinute: body.sendingWindow.endMinute,
              timeZone: body.sendingWindow.timeZone,
            },
          }),
      ...(body.trigger === undefined
        ? {}
        : {
            trigger: {
              minWarmth: body.trigger.minWarmth ?? null,
              minQualification: body.trigger.minQualification ?? null,
            },
          }),
      ...(body.status === undefined ? {} : { status: body.status }),
    });

    response
      .status(201)
      .location(`${request.baseUrl}/tenants/${tenantId}/sequences/${sequence.id}`)
      .json({ sequence: toSequenceJson(sequence) });
  });

  router.get('/tenants/:tenantId/sequences', read, async (request, response) => {
    const tenantId = tenantOf(request);
    const query = SequenceListQuery.parse(request.query);
    const sequences = await service.listSequences(tenantId, {
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });

    response.status(200).json({ sequences: sequences.map(toSequenceJson) });
  });

  router.get('/tenants/:tenantId/sequences/:sequenceId', read, async (request, response) => {
    const tenantId = tenantOf(request);
    const sequenceId = sequenceOf(request.params.sequenceId);
    const sequence = await service.getSequence(tenantId, sequenceId);

    response.status(200).json({ sequence: toSequenceJson(sequence) });
  });

  router.post(
    '/tenants/:tenantId/sequences/:sequenceId/status',
    manage,
    async (request, response) => {
      const tenantId = tenantOf(request);
      const sequenceId = sequenceOf(request.params.sequenceId);
      const body = SequenceStatusBody.parse(request.body as unknown);
      const sequence = await service.updateSequenceStatus(tenantId, sequenceId, body.action);

      response.status(200).json({ sequence: toSequenceJson(sequence) });
    },
  );

  router.post('/tenants/:tenantId/leads/:leadId/follow-ups', manage, async (request, response) => {
    const tenantId = tenantOf(request);
    const leadId = leadOf(request.params.leadId);
    const body = FollowUpBody.parse(request.body as unknown);
    const idempotencyKey = parseIdempotencyKey(request.header('idempotency-key'));

    const result = await service.triggerFollowUp(tenantId, {
      leadId,
      ...(body.templateId === undefined ? {} : { templateId: body.templateId }),
      ...(body.channel === undefined ? {} : { channel: body.channel }),
      ...(body.subject === undefined ? {} : { subject: body.subject }),
      ...(body.body === undefined ? {} : { body: body.body }),
      ...(body.variables === undefined ? {} : { variables: body.variables }),
      ...(body.scheduledFor === undefined ? {} : { scheduledFor: body.scheduledFor }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });

    response.status(result.replayed ? 200 : 201).json({
      message: toMessageJson(result.message),
      dispatched: result.dispatched,
      replayed: result.replayed,
    });
  });

  router.get('/tenants/:tenantId/messages', read, async (request, response) => {
    const tenantId = tenantOf(request);
    const query = MessageListQuery.parse(request.query);
    const messages = await service.listMessages(tenantId, {
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.leadId === undefined ? {} : { leadId: query.leadId }),
      ...(query.sequenceId === undefined ? {} : { sequenceId: query.sequenceId }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });

    response.status(200).json({ messages: messages.map(toMessageJson) });
  });

  router.get('/tenants/:tenantId/messages/:messageId', read, async (request, response) => {
    const tenantId = tenantOf(request);
    const messageId = parseIdentifier(
      z.string().uuid(),
      request.params.messageId,
      'messageId',
      'INVALID_MESSAGE_ID',
    );
    const message = await service.getMessage(tenantId, messageId);

    response.status(200).json({ message: toMessageJson(message) });
  });

  router.post('/tenants/:tenantId/dispatch', dispatch, async (request, response) => {
    const tenantId = tenantOf(request);
    const body = DispatchBody.parse(request.body as unknown);
    const summary = await service.dispatchDue({
      tenantId,
      ...(body.limit === undefined ? {} : { limit: body.limit }),
    });

    response.status(200).json({ dispatch: toDispatchJson(summary) });
  });

  router.get('/webhooks/:provider', (request, response) => {
    const provider = routeParam(request, 'provider') ?? 'unknown';
    const challenge = gateway.verifySubscriptionChallenge({
      provider,
      query: {
        'hub.mode': queryValue(request.query['hub.mode']),
        'hub.verify_token': queryValue(request.query['hub.verify_token']),
        'hub.challenge': queryValue(request.query['hub.challenge']),
      },
    });

    if (challenge === undefined) {
      throw invalidWebhookSignature(provider, 'challenge rejected');
    }

    response.status(200).type('text/plain').send(challenge);
  });

  // Twilio posts form-encoded status callbacks; JSON providers rely on the
  // rawBody captured by the application's JSON parser.
  router.post(
    '/webhooks/:provider',
    raw({ type: 'application/x-www-form-urlencoded', limit: '64kb' }),
    async (request, response) => {
      const provider = routeParam(request, 'provider') ?? 'unknown';
      const rawBody = Buffer.isBuffer(request.body) ? request.body : request.rawBody;
      const host = request.get('host') ?? 'localhost';
      const url = `${request.protocol}://${host}${request.originalUrl}`;

      const result = await service.processDeliveryWebhook({
        provider,
        rawBody,
        headers: headerMap(request.headers),
        url,
      });

      logger.debug({ ...result }, 'outreach delivery webhook handled');
      response.status(200).json(toWebhookJson(result));
    },
  );

  return router;
}
