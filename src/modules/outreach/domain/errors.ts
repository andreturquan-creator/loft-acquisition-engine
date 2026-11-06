import { AppError } from '../../../shared/index.js';

/**
 * Domain errors for the outreach bounded context.
 *
 * Every error carries a stable machine-readable code. `AppError` is the shared
 * kernel's only error contract, so the domain never throws bare strings and the
 * HTTP edge can translate a failure without inspecting message text.
 */
export function invalidTenantId(): AppError {
  return new AppError('tenantId must be a UUID', {
    statusCode: 400,
    code: 'INVALID_TENANT_ID',
    details: { field: 'tenantId' },
  });
}

export function tenantNotFound(): AppError {
  return new AppError('Tenant not found', {
    statusCode: 404,
    code: 'TENANT_NOT_FOUND',
  });
}

export function tenantNotEligible(tenantStatus: string): AppError {
  return new AppError('Tenant must be active before outreach can act', {
    statusCode: 409,
    code: 'TENANT_NOT_ELIGIBLE',
    details: { tenantStatus },
  });
}

export function invalidChannel(value?: string): AppError {
  return new AppError('channel must be one of email, sms or whatsapp', {
    statusCode: 400,
    code: 'INVALID_OUTREACH_CHANNEL',
    details: value === undefined ? { field: 'channel' } : { field: 'channel', value },
  });
}

export function invalidRecipient(channel: string, reason: string): AppError {
  return new AppError(`Recipient is not a valid ${channel} address`, {
    statusCode: 400,
    code: 'INVALID_RECIPIENT',
    details: { field: 'recipient', channel, reason },
  });
}

export function invalidTemplateInput(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_TEMPLATE_INPUT',
    details: { field },
  });
}

export function missingTemplateVariable(field: string, variable: string): AppError {
  return new AppError(`Template variable "${variable}" has no value`, {
    statusCode: 400,
    code: 'INVALID_TEMPLATE_VARIABLE',
    details: { field, variable },
  });
}

export function unresolvedTemplateVariable(field: string, variable: string): AppError {
  return new AppError(`Template contains an unresolved placeholder "${variable}"`, {
    statusCode: 400,
    code: 'INVALID_TEMPLATE_VARIABLE',
    details: { field, variable },
  });
}

export function templateNotFound(): AppError {
  return new AppError('Message template not found', {
    statusCode: 404,
    code: 'TEMPLATE_NOT_FOUND',
  });
}

export function templateCodeTaken(code: string): AppError {
  return new AppError('A template with this code already exists', {
    statusCode: 409,
    code: 'TEMPLATE_CODE_TAKEN',
    details: { code },
  });
}

export function templateVersionConflict(expectedVersion: number): AppError {
  return new AppError('Template was changed by another request; reload and retry', {
    statusCode: 409,
    code: 'TEMPLATE_VERSION_CONFLICT',
    details: { expectedVersion },
  });
}

export function templateArchived(): AppError {
  return new AppError('An archived template cannot be modified', {
    statusCode: 409,
    code: 'TEMPLATE_ARCHIVED',
  });
}

export function templateNotSendable(templateId: string, status: string): AppError {
  return new AppError('Only an active template can be used for outreach', {
    statusCode: 409,
    code: 'TEMPLATE_NOT_SENDABLE',
    details: { templateId, status },
  });
}

export function templateChannelMismatch(templateChannel: string, requested: string): AppError {
  return new AppError('Template channel does not match the requested channel', {
    statusCode: 409,
    code: 'TEMPLATE_CHANNEL_MISMATCH',
    details: { templateChannel, requested },
  });
}

export function invalidSequenceInput(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_SEQUENCE_INPUT',
    details: { field },
  });
}

export function sequenceNotFound(): AppError {
  return new AppError('Outreach sequence not found', {
    statusCode: 404,
    code: 'SEQUENCE_NOT_FOUND',
  });
}

export function sequenceCodeTaken(code: string): AppError {
  return new AppError('A sequence with this code already exists', {
    statusCode: 409,
    code: 'SEQUENCE_CODE_TAKEN',
    details: { code },
  });
}

export function sequenceArchived(): AppError {
  return new AppError('An archived sequence cannot be changed', {
    statusCode: 409,
    code: 'SEQUENCE_ARCHIVED',
  });
}

export function sequenceConflict(): AppError {
  return new AppError('Sequence was changed by another request; reload and retry', {
    statusCode: 409,
    code: 'SEQUENCE_CONFLICT',
  });
}

export function sequenceNotActive(sequenceId: string, status: string): AppError {
  return new AppError('Only an active sequence can enrol a lead', {
    statusCode: 409,
    code: 'SEQUENCE_NOT_ACTIVE',
    details: { sequenceId, status },
  });
}

export function enrollmentNotFound(): AppError {
  return new AppError('Sequence enrolment not found', {
    statusCode: 404,
    code: 'ENROLLMENT_NOT_FOUND',
  });
}

export function invalidMessageInput(field: string, message: string): AppError {
  return new AppError(message, {
    statusCode: 400,
    code: 'INVALID_MESSAGE_INPUT',
    details: { field },
  });
}

export function messageNotFound(): AppError {
  return new AppError('Outreach message not found', {
    statusCode: 404,
    code: 'MESSAGE_NOT_FOUND',
  });
}

export function messageNotDispatchable(messageId: string, status: string): AppError {
  return new AppError('Message is not in a dispatchable state', {
    statusCode: 409,
    code: 'MESSAGE_NOT_DISPATCHABLE',
    details: { messageId, status },
  });
}

export function messageDataCorrupt(field: string): AppError {
  return new AppError(`Stored outreach message has an invalid ${field}`, {
    statusCode: 500,
    code: 'OUTREACH_MESSAGE_DATA_CORRUPT',
    details: { field },
  });
}

export function templateDataCorrupt(field: string): AppError {
  return new AppError(`Stored message template has an invalid ${field}`, {
    statusCode: 500,
    code: 'OUTREACH_TEMPLATE_DATA_CORRUPT',
    details: { field },
  });
}

export function sequenceDataCorrupt(field: string): AppError {
  return new AppError(`Stored outreach sequence has an invalid ${field}`, {
    statusCode: 500,
    code: 'OUTREACH_SEQUENCE_DATA_CORRUPT',
    details: { field },
  });
}

export function invalidTimeZone(value: string): AppError {
  return new AppError('timeZone must be a valid IANA time zone', {
    statusCode: 400,
    code: 'INVALID_TIME_ZONE',
    details: { field: 'timeZone', value },
  });
}

export function invalidSendingWindow(): AppError {
  return new AppError('Sending window must be a valid time zone with distinct start and end', {
    statusCode: 400,
    code: 'INVALID_SENDING_WINDOW',
    details: { field: 'sendingWindow' },
  });
}

export function invalidIdempotencyKey(): AppError {
  return new AppError('Idempotency-Key must be 1-128 URL-safe characters', {
    statusCode: 400,
    code: 'INVALID_IDEMPOTENCY_KEY',
    details: { field: 'idempotencyKey' },
  });
}

export function idempotencyKeyReused(): AppError {
  return new AppError('Idempotency-Key was already used with a different outreach request', {
    statusCode: 409,
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
}

export function leadNotFound(): AppError {
  return new AppError('Lead not found', {
    statusCode: 404,
    code: 'LEAD_NOT_FOUND',
  });
}

export function leadNotContactable(status: string, channel: string): AppError {
  return new AppError('Lead cannot be contacted on this channel', {
    statusCode: 409,
    code: 'LEAD_NOT_CONTACTABLE',
    details: { leadStatus: status, channel },
  });
}

export function recipientSuppressed(channel: string): AppError {
  return new AppError('Recipient has opted out of this channel', {
    statusCode: 409,
    code: 'RECIPIENT_SUPPRESSED',
    details: { channel },
  });
}

export function dailyDispatchLimitReached(limit: number): AppError {
  return new AppError('The daily outreach limit has been reached', {
    statusCode: 429,
    code: 'DISPATCH_DAILY_LIMIT_REACHED',
    details: { dailyLimit: limit },
  });
}

export function channelDisabled(channel: string): AppError {
  return new AppError('This outreach channel is not enabled for the deployment', {
    statusCode: 503,
    code: 'OUTREACH_CHANNEL_DISABLED',
    details: { channel },
  });
}

export function providerUnavailable(channel: string): AppError {
  return new AppError('The messaging provider for this channel is not configured', {
    statusCode: 503,
    code: 'OUTREACH_PROVIDER_UNAVAILABLE',
    details: { channel },
  });
}

export function providerRejected(channel: string, reason: string): AppError {
  return new AppError('The messaging provider rejected the dispatch', {
    statusCode: 502,
    code: 'OUTREACH_PROVIDER_REJECTED',
    details: { channel, reason },
  });
}

export function webhookProviderUnsupported(provider: string): AppError {
  return new AppError('Unsupported webhook provider', {
    statusCode: 404,
    code: 'OUTREACH_WEBHOOK_UNSUPPORTED',
    details: { provider },
  });
}

export function webhookNotConfigured(provider: string): AppError {
  return new AppError('Webhook verification is not configured for this provider', {
    statusCode: 503,
    code: 'OUTREACH_WEBHOOK_NOT_CONFIGURED',
    details: { provider },
  });
}

export function invalidWebhookSignature(provider: string, reason: string): AppError {
  return new AppError('Webhook signature is missing or invalid', {
    statusCode: 400,
    code: 'INVALID_WEBHOOK_SIGNATURE',
    details: { provider, reason },
  });
}

export function invalidWebhookPayload(provider: string, field: string): AppError {
  return new AppError('Webhook payload is not valid', {
    statusCode: 400,
    code: 'INVALID_WEBHOOK_PAYLOAD',
    details: { provider, field },
  });
}

export function unsupportedWebhookContentType(provider: string): AppError {
  return new AppError('Webhook content type is not supported', {
    statusCode: 415,
    code: 'UNSUPPORTED_WEBHOOK_CONTENT_TYPE',
    details: { provider },
  });
}

export function outreachDataCorrupt(field: string): AppError {
  return new AppError(`Stored outreach record has an invalid ${field}`, {
    statusCode: 500,
    code: 'OUTREACH_DATA_CORRUPT',
    details: { field },
  });
}
