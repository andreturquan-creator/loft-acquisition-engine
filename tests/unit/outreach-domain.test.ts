import { describe, expect, it } from 'vitest';
import {
  CHANNEL_POLICIES,
  applyOptOutNotice,
  isRecipientForChannel,
  normalizeRecipient,
  sanitizeBody,
  sanitizeSubject,
} from '../../src/modules/outreach/domain/channel.js';
import {
  MessageTemplate,
  type MessageTemplateSnapshot,
} from '../../src/modules/outreach/domain/message-template.js';
import { SequenceEnrollment } from '../../src/modules/outreach/domain/enrollment.js';
import { OutboundMessage } from '../../src/modules/outreach/domain/outbound-message.js';
import {
  orderedVariables,
  parseTemplateVariables,
  renderTemplate,
} from '../../src/modules/outreach/domain/rendering.js';
import {
  DEFAULT_RETRY_POLICY,
  isWithinSpeedToLead,
  nextAllowedDispatch,
  retryDelayMs,
} from '../../src/modules/outreach/domain/sequence-rules.js';
import { Sequence } from '../../src/modules/outreach/domain/sequence.js';
import { Suppression } from '../../src/modules/outreach/domain/suppression.js';
import {
  createSendingWindow,
  isWithinSendingWindow,
  localDateKey,
  localDateTime,
  nextSendingInstant,
  toInstant,
} from '../../src/modules/outreach/domain/zoned-time.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const TEMPLATE_ID = '22222222-2222-4222-8222-222222222222';
const SECOND_TEMPLATE_ID = '33333333-3333-4333-8333-333333333333';
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';
const SEQUENCE_ID = '55555555-5555-4555-8555-555555555555';
const ENROLLMENT_ID = '66666666-6666-4666-8666-666666666666';
const NOW = new Date('2026-06-15T10:00:00.000Z');
const WINDOW = createSendingWindow({
  startMinute: 8 * 60,
  endMinute: 20 * 60,
  timeZone: 'Europe/London',
});

function templateSnapshot(
  overrides: Partial<MessageTemplateSnapshot> = {},
): MessageTemplateSnapshot {
  return {
    id: TEMPLATE_ID,
    tenantId: TENANT_ID,
    code: 'loft.first_touch',
    name: 'First touch',
    channel: 'sms',
    status: 'active',
    subjectTemplate: null,
    bodyTemplate: 'Hi {{firstName}}, thanks for your enquiry about your {{propertyType}}.',
    variables: ['firstName', 'propertyType'],
    providerTemplateName: null,
    language: 'en',
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('channel rules', () => {
  it('normalizes email addresses and E.164 phone numbers', () => {
    expect(normalizeRecipient('email', '  Sam.Taylor@Example.COM ')).toBe('sam.taylor@example.com');
    expect(normalizeRecipient('sms', '0044 7700 900123')).toBe('+447700900123');
    expect(normalizeRecipient('whatsapp', '+44 (7700) 900-123')).toBe('+447700900123');
    expect(isRecipientForChannel('sms', '+447700900123')).toBe(true);
    expect(isRecipientForChannel('email', 'not-an-email')).toBe(false);
  });

  it('rejects malformed recipients and sanitizes provider-hostile characters', () => {
    expect(() => normalizeRecipient('whatsapp', '07700900123')).toThrow(/valid whatsapp address/);
    expect(() => normalizeRecipient('email', 'a@b')).toThrow(/email address/);
    expect(sanitizeBody('Hello\r\nworld\u0000\u0007!')).toBe('Hello\nworld!');
    expect(sanitizeSubject('  A   quick\nquestion ')).toBe('A quick question');
  });

  it('appends an opt-out notice exactly once per channel', () => {
    const sms = applyOptOutNotice('sms', 'Hi Sam');
    expect(sms).toContain('Reply STOP to opt out.');
    expect(applyOptOutNotice('sms', sms)).toBe(sms);
    expect(CHANNEL_POLICIES.email.respectsQuietHours).toBe(false);
    expect(CHANNEL_POLICIES.sms.respectsQuietHours).toBe(true);
  });
});

describe('template rendering', () => {
  it('extracts variables in first-occurrence order and rejects malformed placeholders', () => {
    expect(
      parseTemplateVariables('Hi {{firstName}} about {{postcode}} - {{firstName}}', null),
    ).toEqual(['firstName', 'postcode']);
    expect(() => parseTemplateVariables('Hi {{First Name}}')).toThrow(/not a valid variable/);
    expect(() => parseTemplateVariables('Hi {{firstName')).toThrow(/unbalanced/);
  });

  it('fails loudly when a variable has no value', () => {
    expect(() => renderTemplate('Hi {{firstName}}', {}, 'body')).toThrow(/"firstName"/);
    expect(orderedVariables(['firstName'], { firstName: ' Sam ' }, 'body')).toEqual([
      { name: 'firstName', value: 'Sam' },
    ]);
  });
});

describe('message templates', () => {
  it('creates an email template, renders it and persists the variable order', () => {
    const template = MessageTemplate.create({
      id: TEMPLATE_ID,
      tenantId: TENANT_ID,
      code: 'loft.follow_up',
      name: 'Follow up',
      channel: 'email',
      subject: 'Your loft enquiry, {{firstName}}',
      body: 'Hi {{firstName}}, is your {{propertyType}} still available?',
      now: NOW,
    });

    expect(template.status).toBe('active');
    expect(template.version).toBe(1);
    expect(template.variables).toEqual(['firstName', 'propertyType']);

    const rendered = template.render({ firstName: 'Sam', propertyType: 'terraced house' });
    expect(rendered.subject).toBe('Your loft enquiry, Sam');
    expect(rendered.body).toContain('Hi Sam, is your terraced house still available?');
    expect(rendered.body).toContain('stop receiving messages');
    expect(rendered.variables).toEqual([
      { name: 'firstName', value: 'Sam' },
      { name: 'propertyType', value: 'terraced house' },
    ]);
  });

  it('enforces per-channel subject and provider-template rules', () => {
    expect(() =>
      MessageTemplate.create({
        id: TEMPLATE_ID,
        tenantId: TENANT_ID,
        code: 'loft.no_subject',
        name: 'No subject',
        channel: 'email',
        body: 'Hello',
        now: NOW,
      }),
    ).toThrow(/email templates require a subject/);

    expect(() =>
      MessageTemplate.create({
        id: TEMPLATE_ID,
        tenantId: TENANT_ID,
        code: 'loft.sms_subject',
        name: 'SMS subject',
        channel: 'sms',
        subject: 'Not allowed',
        body: 'Hello',
        now: NOW,
      }),
    ).toThrow(/cannot have a subject/);

    expect(() =>
      MessageTemplate.create({
        id: TEMPLATE_ID,
        tenantId: TENANT_ID,
        code: 'loft.whatsapp_missing',
        name: 'WhatsApp',
        channel: 'whatsapp',
        body: 'Hi {{firstName}}',
        now: NOW,
      }),
    ).toThrow(/approved template name/);

    const whatsapp = MessageTemplate.create({
      id: TEMPLATE_ID,
      tenantId: TENANT_ID,
      code: 'loft.whatsapp',
      name: 'WhatsApp',
      channel: 'whatsapp',
      body: 'Hi {{firstName}}, can we book your survey?',
      providerTemplateName: 'loft_survey',
      language: 'en_GB',
      now: NOW,
    });

    const rendered = whatsapp.render({ firstName: 'Sam' });
    expect(whatsapp.providerTemplateName).toBe('loft_survey');
    expect(rendered.variables.map((variable) => variable.value)).toEqual(['Sam']);
  });

  it('versions edits and makes archival terminal', () => {
    const template = MessageTemplate.reconstitute(templateSnapshot());
    const revised = template.revise({
      name: 'First touch v2',
      body: 'Hello {{firstName}}, still thinking about your loft?',
      now: new Date(NOW.getTime() + 60_000),
    });

    expect(revised.version).toBe(2);
    expect(revised.variables).toEqual(['firstName']);
    expect(revised.bodyTemplate).toContain('still thinking');

    const archived = revised.archive(NOW);
    expect(archived.status).toBe('archived');
    expect(archived.archive(NOW)).toBe(archived);
    expect(() => archived.revise({ name: 'nope', body: 'nope', now: NOW })).toThrow(/archived/);
  });

  it('rejects a stored template whose variable list drifted', () => {
    expect(() =>
      MessageTemplate.reconstitute(templateSnapshot({ variables: ['firstName'] })),
    ).toThrow(/variables/);
  });
});

describe('outbound message state machine', () => {
  function queued(): OutboundMessage {
    return OutboundMessage.queue({
      id: MESSAGE_ID,
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      channel: 'email',
      recipient: 'sam@example.com',
      subject: 'Your loft enquiry',
      body: 'Hi Sam, can we book your survey?',
      idempotencyKey: 'manual:first-touch',
      scheduledFor: NOW,
      now: NOW,
    });
  }

  it('queues with the opt-out notice and enforces channel rules', () => {
    const message = queued();
    expect(message.status).toBe('queued');
    expect(message.body).toContain('stop receiving messages');
    expect(message.attempts).toBe(0);
    expect(message.maxAttempts).toBe(5);

    expect(() =>
      OutboundMessage.queue({
        id: MESSAGE_ID,
        tenantId: TENANT_ID,
        leadId: LEAD_ID,
        channel: 'email',
        recipient: 'sam@example.com',
        body: 'No subject',
        idempotencyKey: 'manual:no-subject',
        scheduledFor: NOW,
        now: NOW,
      }),
    ).toThrow(/requires a subject/);

    expect(() =>
      OutboundMessage.queue({
        id: MESSAGE_ID,
        tenantId: TENANT_ID,
        leadId: LEAD_ID,
        channel: 'whatsapp',
        recipient: '+447700900123',
        body: 'Hello',
        idempotencyKey: 'manual:whatsapp',
        scheduledFor: NOW,
        now: NOW,
      }),
    ).toThrow(/approved provider template/);
  });

  it('moves queued -> sent -> delivered -> replied', () => {
    const sent = queued().markSent({
      provider: 'sendgrid',
      providerMessageId: 'sg-123',
      acceptedAt: NOW,
      now: NOW,
    });
    expect(sent.status).toBe('sent');

    const delivered = sent.markDelivered(new Date(NOW.getTime() + 5_000), NOW);
    expect(delivered.status).toBe('delivered');
    expect(delivered.deliveredAt?.toISOString()).toBe('2026-06-15T10:00:05.000Z');

    const replied = delivered.markReplied(new Date(NOW.getTime() + 60_000), NOW);
    expect(replied.status).toBe('replied');
    expect(replied.repliedAt?.toISOString()).toBe('2026-06-15T10:01:00.000Z');

    expect(() =>
      sent.markSent({ provider: 'sendgrid', providerMessageId: 'sg-123', acceptedAt: NOW }),
    ).toThrow(/not in a dispatchable state/);
  });

  it('applies receipts idempotently and ignores stale or mismatched events', () => {
    const sent = queued().markSent({
      provider: 'twilio',
      providerMessageId: 'SM123abc',
      acceptedAt: NOW,
      now: NOW,
    });

    const receipt = {
      provider: 'twilio',
      providerMessageId: 'SM123abc',
      state: 'delivered' as const,
      occurredAt: NOW,
      failureCode: null,
      failureReason: null,
    };

    expect(sent.applyReceipt(receipt, NOW)?.status).toBe('delivered');
    expect(sent.applyReceipt({ ...receipt, providerMessageId: 'other' }, NOW)).toBeUndefined();

    const failed = sent.markFailed('PROVIDER_REJECTED', 'No such number', NOW);
    expect(failed.status).toBe('failed');
    expect(failed.applyReceipt({ ...receipt, state: 'replied' }, NOW)?.status).toBe('replied');
    expect(failed.applyReceipt(receipt, NOW)).toBeUndefined();
  });

  it('schedules retries without losing the original schedule', () => {
    const message = queued();
    const retryAt = new Date(NOW.getTime() + 30_000);
    const retried = message.releaseForRetry({
      failureCode: 'PROVIDER_TIMEOUT',
      failureReason: 'Provider timed out',
      retryAt,
      now: NOW,
    });

    expect(retried.status).toBe('queued');
    expect(retried.nextAttemptAt?.toISOString()).toBe('2026-06-15T10:00:30.000Z');
    expect(retried.scheduledFor.toISOString()).toBe(NOW.toISOString());
    expect(retried.failureCode).toBe('PROVIDER_TIMEOUT');
    expect(retried.canRetry()).toBe(true);

    expect(() =>
      message.releaseForRetry({
        failureCode: 'PROVIDER_TIMEOUT',
        failureReason: 'Provider timed out',
        retryAt: new Date(NOW.getTime() - 1),
        now: NOW,
      }),
    ).toThrow(/must not be in the past/);
  });
});

describe('sequences and enrolments', () => {
  function sequence(overrides: Partial<Parameters<typeof Sequence.create>[0]> = {}): Sequence {
    return Sequence.create({
      id: SEQUENCE_ID,
      tenantId: TENANT_ID,
      code: 'loft.speed_to_lead',
      name: 'Speed to lead',
      steps: [
        { channel: 'sms', templateId: TEMPLATE_ID, delayMinutes: 0 },
        { channel: 'email', templateId: SECOND_TEMPLATE_ID, delayMinutes: 60 },
      ],
      trigger: { minWarmth: 'warm', minQualification: 'nurture' },
      dailyLimit: 100,
      now: NOW,
      ...overrides,
    });
  }

  it('validates steps, delays and the daily allowance', () => {
    expect(sequence().stepCount).toBe(2);
    expect(sequence().stepAt(2)?.delayMinutes).toBe(60);
    expect(sequence().nextStepAfter(1)?.stepNumber).toBe(2);
    expect(sequence().nextStepAfter(2)).toBeUndefined();

    expect(() =>
      sequence({
        steps: [{ channel: 'sms', templateId: TEMPLATE_ID, delayMinutes: 5 }],
      }),
    ).toThrow(/first sequence step must have no delay/);

    expect(() => sequence({ dailyLimit: 0 })).toThrow(/dailyLimit/);

    expect(() =>
      sequence({
        steps: [
          { channel: 'sms', templateId: TEMPLATE_ID, delayMinutes: 0 },
          { channel: 'sms', templateId: TEMPLATE_ID, delayMinutes: 10_081 },
        ],
      }),
    ).toThrow(/delayMinutes/);
  });

  it('matches leads against the trigger threshold', () => {
    const s = sequence();
    expect(s.matches('warm', 'qualified')).toBe(true);
    expect(s.matches('hot', 'nurture')).toBe(true);
    expect(s.matches('cool', 'qualified')).toBe(false);
    expect(s.matches('hot', 'disqualified')).toBe(false);
  });

  it('advances, completes and stops an enrolment idempotently', () => {
    const enrollment = SequenceEnrollment.enroll({
      id: ENROLLMENT_ID,
      tenantId: TENANT_ID,
      sequenceId: SEQUENCE_ID,
      leadId: LEAD_ID,
      currentStep: 1,
      nextDispatchAt: new Date(NOW.getTime() + 60_000),
      now: NOW,
    });

    const advanced = enrollment.advance(2, new Date(NOW.getTime() + 3_600_000), NOW);
    expect(advanced.currentStep).toBe(2);
    expect(advanced.status).toBe('active');

    expect(() => advanced.advance(2, new Date(NOW.getTime() + 7_200_000), NOW)).toThrow(
      /move the enrolment forward/,
    );

    const completed = advanced.complete(NOW);
    expect(completed.status).toBe('completed');
    expect(completed.complete(NOW)).toBe(completed);
    expect(completed.stop('late-reply', NOW)).toBe(completed);

    const stopped = enrollment.stop('reply-received', NOW);
    expect(stopped.status).toBe('stopped');
    expect(stopped.stoppedReason).toBe('reply-received');
    expect(stopped.stop('again', NOW)).toBe(stopped);

    const rescheduled = enrollment.reschedule(new Date(NOW.getTime() + 120_000), NOW);
    expect(rescheduled.currentStep).toBe(1);
  });
});

describe('retry, speed-to-lead and quiet hours', () => {
  it('backs off exponentially and caps the delay', () => {
    expect(retryDelayMs(1)).toBe(30_000);
    expect(retryDelayMs(2)).toBe(60_000);
    expect(retryDelayMs(3)).toBe(120_000);
    expect(retryDelayMs(50)).toBe(DEFAULT_RETRY_POLICY.maxDelayMs);
  });

  it('measures the speed-to-lead target', () => {
    const trigger = new Date('2026-06-15T10:00:00.000Z');
    expect(isWithinSpeedToLead(trigger, new Date(trigger.getTime() + 45_000))).toBe(true);
    expect(isWithinSpeedToLead(trigger, new Date(trigger.getTime() + 61_000))).toBe(false);
    expect(isWithinSpeedToLead(trigger, new Date(trigger.getTime() - 1))).toBe(false);
  });

  it('holds intrusive channels until the window opens but sends email immediately', () => {
    const early = new Date('2026-06-15T02:00:00.000Z'); // 03:00 in London
    expect(nextAllowedDispatch(early, 'email', WINDOW).toISOString()).toBe(early.toISOString());
    expect(nextAllowedDispatch(early, 'sms', WINDOW).toISOString()).toBe(
      '2026-06-15T07:00:00.000Z',
    );
    expect(isWithinSendingWindow(new Date('2026-06-15T12:00:00.000Z'), WINDOW)).toBe(true);
  });
});

describe('zoned time', () => {
  it('rejects invalid windows and time zones', () => {
    expect(() =>
      createSendingWindow({ startMinute: 0, endMinute: 0, timeZone: 'Europe/London' }),
    ).toThrow(/distinct start and end/);
    expect(() =>
      createSendingWindow({ startMinute: 0, endMinute: 60, timeZone: 'Mars/Olympus' }),
    ).toThrow(/IANA time zone/);
  });

  it('handles windows that cross midnight', () => {
    const overnight = createSendingWindow({
      startMinute: 20 * 60,
      endMinute: 8 * 60,
      timeZone: 'Europe/London',
    });
    expect(isWithinSendingWindow(new Date('2026-06-15T21:00:00.000Z'), overnight)).toBe(true);
    expect(isWithinSendingWindow(new Date('2026-06-15T12:00:00.000Z'), overnight)).toBe(false);
  });

  it('returns the next opening instant and the local calendar key', () => {
    const midday = new Date('2026-06-15T12:00:00.000Z'); // 13:00 BST
    expect(nextSendingInstant(midday, WINDOW).toISOString()).toBe(midday.toISOString());

    const afterHours = new Date('2026-06-15T21:00:00.000Z'); // 22:00 BST
    expect(nextSendingInstant(afterHours, WINDOW).toISOString()).toBe('2026-06-16T07:00:00.000Z');
    expect(localDateKey(new Date('2026-06-15T23:30:00.000Z'), 'Europe/London')).toBe('2026-06-16');
  });

  it('resolves wall-clock times across the spring DST transition', () => {
    const eight = toInstant({ year: 2026, month: 3, day: 29, hour: 8, minute: 0 }, 'Europe/London');
    expect(eight.toISOString()).toBe('2026-03-29T07:00:00.000Z');

    const gap = toInstant({ year: 2026, month: 3, day: 29, hour: 1, minute: 30 }, 'Europe/London');
    const local = localDateTime(gap, 'Europe/London');
    expect(local.hour).toBe(2);
    expect(local.minute).toBe(30);
  });
});

describe('suppressions', () => {
  it('normalizes the recipient and records the reason', () => {
    const suppression = Suppression.create({
      tenantId: TENANT_ID,
      channel: 'sms',
      recipient: '0044 7700 900123',
      reason: 'stop_keyword',
      now: NOW,
    });

    expect(suppression.recipient).toBe('+447700900123');
    expect(suppression.reason).toBe('stop_keyword');
    expect(Suppression.reconstitute(suppression.toSnapshot()).reason).toBe('stop_keyword');
  });
});
