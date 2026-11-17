import { describe, expect, it } from 'vitest';
import { DispatchDueMessagesHandler } from '../../src/modules/outreach/application/commands/dispatch-messages.handler.js';
import { EnrollLeadHandler } from '../../src/modules/outreach/application/commands/enroll-lead.handler.js';
import { ProcessDeliveryWebhookHandler } from '../../src/modules/outreach/application/commands/process-delivery-webhook.handler.js';
import { ProcessDueSequencesHandler } from '../../src/modules/outreach/application/commands/process-due-sequences.handler.js';
import { TriggerFollowUpHandler } from '../../src/modules/outreach/application/commands/trigger-follow-up.handler.js';
import { LeadScoredEventConsumer } from '../../src/modules/outreach/application/lead-scored-consumer.js';
import { TenantGuard } from '../../src/modules/outreach/application/tenant-guard.js';
import type { InboundEventRecord } from '../../src/modules/outreach/application/ports/integration-event-repository.js';
import type { LeadContactRecord } from '../../src/modules/outreach/application/ports/lead-directory.js';
import { MessageTemplate } from '../../src/modules/outreach/domain/message-template.js';
import { Sequence } from '../../src/modules/outreach/domain/sequence.js';
import { Suppression } from '../../src/modules/outreach/domain/suppression.js';
import { createSendingWindow } from '../../src/modules/outreach/domain/zoned-time.js';
import pino from 'pino';
import {
  FakeLeadDirectory,
  FakeMessagingGateway,
  FakeTenantVerification,
  InMemoryDeliveryRepository,
  InMemoryIntegrationEventRepository,
  InMemoryMessageRepository,
  InMemorySequenceRepository,
  InMemoryTemplateRepository,
  permanentProviderError,
  retryableProviderError,
} from '../helpers/outreach-fakes.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const SECOND_TENANT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const SMS_TEMPLATE_ID = '22222222-2222-4222-8222-222222222222';
const EMAIL_TEMPLATE_ID = '33333333-3333-4333-8333-333333333333';
const SEQUENCE_ID = '55555555-5555-4555-8555-555555555555';
const EVALUATION_ID = '77777777-7777-4777-8777-777777777777';
const NOW = new Date('2026-06-15T10:00:00.000Z');

const logger = pino({ level: 'silent' });

interface Fixture {
  readonly tenants: FakeTenantVerification;
  readonly leads: FakeLeadDirectory;
  readonly templates: InMemoryTemplateRepository;
  readonly sequences: InMemorySequenceRepository;
  readonly messages: InMemoryMessageRepository;
  readonly deliveries: InMemoryDeliveryRepository;
  readonly events: InMemoryIntegrationEventRepository;
  readonly gateway: FakeMessagingGateway;
  readonly enroll: EnrollLeadHandler;
  readonly trigger: TriggerFollowUpHandler;
  readonly dispatcher: DispatchDueMessagesHandler;
  readonly processSequences: ProcessDueSequencesHandler;
  readonly webhook: ProcessDeliveryWebhookHandler;
  readonly consumer: LeadScoredEventConsumer;
  readonly clock: { now: Date };
}

function leadRecord(overrides: Partial<LeadContactRecord> = {}): LeadContactRecord {
  return {
    leadId: LEAD_ID,
    tenantId: TENANT_ID,
    status: 'new',
    warmth: 'hot',
    fullName: 'Sam Taylor',
    email: 'sam@example.com',
    phone: '+447700900123',
    postcode: 'SW1A 1AA',
    propertyType: 'terraced',
    capturedAt: NOW,
    outreachApproved: true,
    ...overrides,
  };
}

async function createFixture(
  options: { readonly events?: readonly InboundEventRecord[] } = {},
): Promise<Fixture> {
  const clock = { now: NOW };
  const now = (): Date => clock.now;
  const retryPolicy = { maxAttempts: 3, baseDelayMs: 30_000, maxDelayMs: 300_000 };

  const tenants = new FakeTenantVerification();
  const leads = new FakeLeadDirectory();
  leads.leads.set(LEAD_ID, leadRecord());

  const templates = new InMemoryTemplateRepository();
  const sequences = new InMemorySequenceRepository();
  const messages = new InMemoryMessageRepository();
  const deliveries = new InMemoryDeliveryRepository(messages);
  const events = new InMemoryIntegrationEventRepository(options.events);
  const gateway = new FakeMessagingGateway();

  const smsTemplate = MessageTemplate.create({
    id: SMS_TEMPLATE_ID,
    tenantId: TENANT_ID,
    code: 'loft.sms_first',
    name: 'SMS first touch',
    channel: 'sms',
    body: 'Hi {{firstName}}, thanks for your {{propertyType}} enquiry.',
    now: NOW,
  });
  const emailTemplate = MessageTemplate.create({
    id: EMAIL_TEMPLATE_ID,
    tenantId: TENANT_ID,
    code: 'loft.email_follow_up',
    name: 'Email follow up',
    channel: 'email',
    subject: 'Your {{propertyType}} loft enquiry',
    body: 'Hi {{firstName}}, can we book a survey for your {{propertyType}}?',
    now: NOW,
  });
  await templates.insert(smsTemplate);
  await templates.insert(emailTemplate);

  const sequence = Sequence.create({
    id: SEQUENCE_ID,
    tenantId: TENANT_ID,
    code: 'loft.speed_to_lead',
    name: 'Speed to lead',
    steps: [
      { channel: 'sms', templateId: SMS_TEMPLATE_ID, delayMinutes: 0 },
      { channel: 'email', templateId: EMAIL_TEMPLATE_ID, delayMinutes: 1_440 },
    ],
    trigger: { minWarmth: 'warm', minQualification: 'nurture' },
    dailyLimit: 100,
    status: 'active',
    now: NOW,
  });
  await sequences.insert(sequence);

  const tenantGuard = new TenantGuard(tenants);
  const defaultSendingWindow = createSendingWindow({
    startMinute: 8 * 60,
    endMinute: 20 * 60,
    timeZone: 'Europe/London',
  });

  const dispatcher = new DispatchDueMessagesHandler({
    messages,
    sequences,
    leads,
    deliveries,
    gateway,
    tenantGuard,
    logger,
    retryPolicy,
    leaseMs: 60_000,
    defaultSendingWindow,
    defaultDailyLimit: 100,
    now,
  });

  const enroll = new EnrollLeadHandler({
    sequences,
    templates,
    messages,
    leads,
    tenantGuard,
    dispatcher,
    logger,
    senderName: 'Loft Conversions',
    maxAttempts: retryPolicy.maxAttempts,
    now,
  });

  const trigger = new TriggerFollowUpHandler({
    templates,
    messages,
    leads,
    tenantGuard,
    dispatcher,
    logger,
    senderName: 'Loft Conversions',
    defaultSendingWindow,
    defaultDailyLimit: 100,
    maxAttempts: retryPolicy.maxAttempts,
    now,
  });

  const processSequences = new ProcessDueSequencesHandler({
    sequences,
    templates,
    messages,
    leads,
    tenantGuard,
    logger,
    senderName: 'Loft Conversions',
    maxAttempts: retryPolicy.maxAttempts,
    now,
  });

  const webhook = new ProcessDeliveryWebhookHandler({
    gateway,
    deliveries,
    messages,
    sequences,
    logger,
    now,
  });

  const consumer = new LeadScoredEventConsumer({
    events,
    enrollLead: enroll,
    logger,
    consumerName: 'outreach.lead-scored',
    batchSize: 10,
    maxAttempts: 3,
    retryPolicy,
    now,
  });

  return {
    tenants,
    leads,
    templates,
    sequences,
    messages,
    deliveries,
    events,
    gateway,
    enroll,
    trigger,
    dispatcher,
    processSequences,
    webhook,
    consumer,
    clock,
  };
}

function enrollCommand() {
  return {
    leadId: LEAD_ID,
    evaluationId: EVALUATION_ID,
    score: 88,
    warmth: 'hot' as const,
    qualification: 'qualified' as const,
    propertyType: 'terraced',
    timeline: 'immediate',
    budgetBand: '60k_plus',
    triggeredAt: NOW,
  };
}

function scoredEvent(): InboundEventRecord {
  return {
    id: '88888888-8888-4888-8888-888888888888',
    tenantId: TENANT_ID,
    eventType: 'ai-engine.lead.scored',
    occurredAt: NOW,
    payload: {
      evaluationId: EVALUATION_ID,
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      score: 88,
      confidence: 100,
      warmth: 'hot',
      qualification: 'qualified',
      propertyType: 'terraced',
      timeline: 'immediate',
      budgetBand: '60k_plus',
      configurationVersion: 1,
      evaluatedAt: NOW.toISOString(),
    },
  };
}

describe('lead enrolment', () => {
  it('enrols a scored lead and sends the first touch immediately', async () => {
    const fixture = await createFixture();

    const result = await fixture.enroll.handle(TENANT_ID, enrollCommand());

    expect(result.outcome).toBe('enrolled');
    expect(result.dispatched).toBe(true);
    expect(fixture.sequences.enrollments.size).toBe(1);

    const stored = [...fixture.messages.messages.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]?.channel).toBe('sms');
    expect(stored[0]?.status).toBe('sent');
    expect(stored[0]?.providerMessageId).toBe('provider-1');
    expect(fixture.gateway.sent).toHaveLength(1);
    expect(stored[0]?.body).toContain('Hi Sam');
    expect(stored[0]?.body).toContain('Reply STOP');
  });

  it('treats a replayed scored lead as a duplicate', async () => {
    const fixture = await createFixture();

    await fixture.enroll.handle(TENANT_ID, enrollCommand());
    const replay = await fixture.enroll.handle(TENANT_ID, enrollCommand());

    expect(replay.outcome).toBe('duplicate');
    expect(fixture.sequences.enrollments.size).toBe(1);
    expect(fixture.messages.messages.size).toBe(1);
    expect(fixture.gateway.sent).toHaveLength(1);
  });

  it('skips a lead that can no longer be contacted', async () => {
    const fixture = await createFixture();
    fixture.leads.leads.set(LEAD_ID, leadRecord({ status: 'archived' }));

    const result = await fixture.enroll.handle(TENANT_ID, enrollCommand());
    expect(result).toMatchObject({ outcome: 'skipped', reason: 'lead-not-contactable' });
  });

  it('skips an enquiry that has not been approved for outreach', async () => {
    // Regression: an unauthenticated form submission must not trigger an
    // automated message to the contact it supplied.
    const fixture = await createFixture();
    fixture.leads.leads.set(LEAD_ID, leadRecord({ outreachApproved: false }));

    const result = await fixture.enroll.handle(TENANT_ID, enrollCommand());
    expect(result).toMatchObject({ outcome: 'skipped', reason: 'outreach-not-approved' });
    expect(fixture.gateway.sent).toHaveLength(0);
  });

  it('reports no matching sequence when the tenant has none', async () => {
    const fixture = await createFixture();
    fixture.sequences.sequences.clear();

    const result = await fixture.enroll.handle(TENANT_ID, enrollCommand());
    expect(result).toMatchObject({ outcome: 'skipped', reason: 'no-matching-sequence' });
  });
});

describe('manual follow-ups', () => {
  it('renders inline copy, sends it and replays an idempotent retry', async () => {
    const fixture = await createFixture();

    const first = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'email',
      subject: 'Quick question',
      body: 'Hi {{firstName}}, is your {{propertyType}} still available?',
      idempotencyKey: 'manual:follow-up-1',
    });

    expect(first.dispatched).toBe(true);
    expect(first.message.status).toBe('sent');
    expect(fixture.gateway.sent).toHaveLength(1);
    expect(fixture.gateway.sent[0]?.subject).toBe('Quick question');
    expect(fixture.gateway.sent[0]?.body).toContain('is your terraced still available?');

    const replay = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'email',
      subject: 'Quick question',
      body: 'Hi {{firstName}}, is your {{propertyType}} still available?',
      idempotencyKey: 'manual:follow-up-1',
    });

    expect(replay.replayed).toBe(true);
    expect(fixture.gateway.sent).toHaveLength(1);
  });

  it('rejects an idempotency key reused with different copy', async () => {
    const fixture = await createFixture();

    await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'First message',
      idempotencyKey: 'manual:conflict',
    });

    await expect(
      fixture.trigger.handle(TENANT_ID, {
        leadId: LEAD_ID,
        channel: 'sms',
        body: 'Different message',
        idempotencyKey: 'manual:conflict',
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('defers an intrusive channel to the next sending window', async () => {
    const fixture = await createFixture();
    fixture.clock.now = new Date('2026-06-15T02:00:00.000Z'); // 03:00 in London

    const result = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'Hi {{firstName}}, are you still planning your loft?',
      idempotencyKey: 'manual:quiet-hours',
    });

    expect(result.dispatched).toBe(false);
    expect(result.message.status).toBe('queued');
    expect(result.message.scheduledFor.toISOString()).toBe('2026-06-15T07:00:00.000Z');
    expect(fixture.gateway.sent).toHaveLength(0);
  });

  it('uses an approved template when one is supplied', async () => {
    const fixture = await createFixture();

    const result = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      templateId: EMAIL_TEMPLATE_ID,
      variables: { firstName: 'Alex' },
    });

    expect(result.message.templateId).toBe(EMAIL_TEMPLATE_ID);
    expect(fixture.gateway.sent[0]?.body).toContain('Hi Alex');
    expect(fixture.gateway.sent[0]?.subject).toContain('Your terraced loft enquiry');
  });
});

describe('dispatch', () => {
  it('retries a transient provider failure and succeeds on the next attempt', async () => {
    const fixture = await createFixture();
    fixture.gateway.sendBehaviour = () => Promise.reject(retryableProviderError());

    const first = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'Hi {{firstName}}',
      idempotencyKey: 'manual:retry',
    });

    expect(first.dispatched).toBe(false);
    const retried = [...fixture.messages.messages.values()][0];
    expect(retried?.status).toBe('queued');
    expect(retried?.attempts).toBe(1);
    expect(retried?.nextAttemptAt?.toISOString()).toBe('2026-06-15T10:00:30.000Z');
    expect(retried?.failureCode).toBe('PROVIDER_TIMEOUT');

    fixture.clock.now = new Date('2026-06-15T10:01:00.000Z');
    fixture.gateway.sendBehaviour = (_request) =>
      Promise.resolve({
        provider: 'twilio',
        providerMessageId: 'provider-retry',
        acceptedAt: fixture.clock.now,
      });

    const summary = await fixture.dispatcher.dispatchDue({ tenantId: TENANT_ID });
    expect(summary.sent).toBe(1);
    expect(summary.retried).toBe(0);

    const sent = [...fixture.messages.messages.values()][0];
    expect(sent?.status).toBe('sent');
    expect(sent?.attempts).toBe(2);
  });

  it('fails permanently on a rejected provider response', async () => {
    const fixture = await createFixture();
    fixture.gateway.sendBehaviour = () => Promise.reject(permanentProviderError());

    const result = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'Hi {{firstName}}',
      idempotencyKey: 'manual:permanent',
    });

    expect(result.message.status).toBe('failed');
    expect(result.message.failureCode).toBe('PROVIDER_REJECTED');
    expect(result.message.attempts).toBe(1);
  });

  it('refuses to send to a suppressed recipient without calling the provider', async () => {
    const fixture = await createFixture();
    const suppressionMessage = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'First',
      idempotencyKey: 'manual:before-stop',
    });
    expect(suppressionMessage.message.status).toBe('sent');

    await fixture.deliveries.addSuppression(
      Suppression.create({
        tenantId: TENANT_ID,
        channel: 'sms',
        recipient: '+447700900123',
        reason: 'stop_keyword',
        now: NOW,
      }),
    );

    const result = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'Second',
      idempotencyKey: 'manual:after-stop',
    });

    expect(result.message.status).toBe('failed');
    expect(result.message.failureCode).toBe('RECIPIENT_SUPPRESSED');
    expect(fixture.gateway.sent).toHaveLength(1);
  });

  it('defers a queued message when the tenant is suspended', async () => {
    const fixture = await createFixture();
    fixture.clock.now = new Date('2026-06-15T02:00:00.000Z'); // outside the window

    const queued = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'Hi {{firstName}}',
      idempotencyKey: 'manual:suspend',
    });
    expect(queued.message.status).toBe('queued');

    fixture.clock.now = new Date('2026-06-15T08:00:00.000Z');
    fixture.tenants.status = 'inactive';

    const summary = await fixture.dispatcher.dispatchDue({ tenantId: TENANT_ID });
    expect(summary.deferred).toBe(1);
    expect(fixture.gateway.sent).toHaveLength(0);
    expect(fixture.messages.messages.get(queued.message.id)?.status).toBe('queued');
  });
});
describe('sequence tick', () => {
  it('queues the next step when it is due and advances the enrolment', async () => {
    const fixture = await createFixture();
    await fixture.enroll.handle(TENANT_ID, enrollCommand());

    fixture.clock.now = new Date('2026-06-16T10:00:00.000Z');
    const result = await fixture.processSequences.handle({ tenantId: TENANT_ID });

    expect(result.queued).toBe(1);
    const second = [...fixture.messages.messages.values()].find(
      (message) => message.sequenceStep === 2,
    );
    expect(second?.channel).toBe('email');
    expect(second?.status).toBe('queued');

    const enrollment = [...fixture.sequences.enrollments.values()][0];
    expect(enrollment?.currentStep).toBe(2);
  });

  it('completes an enrolment after its final step', async () => {
    const fixture = await createFixture();
    fixture.sequences.sequences.clear();
    const single = Sequence.create({
      id: SEQUENCE_ID,
      tenantId: TENANT_ID,
      code: 'loft.single',
      name: 'Single touch',
      steps: [{ channel: 'sms', templateId: SMS_TEMPLATE_ID, delayMinutes: 0 }],
      trigger: { minWarmth: 'warm', minQualification: 'nurture' },
      status: 'active',
      now: NOW,
    });
    await fixture.sequences.insert(single);

    await fixture.enroll.handle(TENANT_ID, enrollCommand());
    fixture.clock.now = new Date('2026-06-16T10:00:00.000Z');
    const result = await fixture.processSequences.handle({ tenantId: TENANT_ID });

    expect(result.completed).toBe(1);
    const enrollment = [...fixture.sequences.enrollments.values()][0];
    expect(enrollment?.status).toBe('completed');
  });

  it('pushes a paused cadence forward without queueing a message', async () => {
    const fixture = await createFixture();
    await fixture.enroll.handle(TENANT_ID, enrollCommand());

    const sequence = [...fixture.sequences.sequences.values()][0];
    if (sequence === undefined) {
      throw new Error('sequence missing');
    }
    await fixture.sequences.saveStatus(sequence.pause(NOW));

    fixture.clock.now = new Date('2026-06-16T10:00:00.000Z');
    const result = await fixture.processSequences.handle({ tenantId: TENANT_ID });

    expect(result.skipped).toBe(1);
    const messages = [...fixture.messages.messages.values()];
    expect(messages).toHaveLength(1);
    const enrollment = [...fixture.sequences.enrollments.values()][0];
    expect(enrollment?.status).toBe('active');
    expect(enrollment?.nextDispatchAt.getTime()).toBeGreaterThan(
      new Date('2026-06-16T10:00:00.000Z').getTime(),
    );
  });
});

describe('delivery webhooks', () => {
  async function sentMessage(fixture: Fixture) {
    await fixture.enroll.handle(TENANT_ID, enrollCommand());
    const message = [...fixture.messages.messages.values()][0];
    if (message?.providerMessageId === null || message === undefined) {
      throw new Error('message was not sent');
    }
    return message;
  }

  it('applies a delivered receipt and ignores a replayed webhook', async () => {
    const fixture = await createFixture();
    const message = await sentMessage(fixture);
    fixture.gateway.webhook = {
      provider: 'twilio',
      eventId: 'twilio:event-1',
      deliveries: [
        {
          provider: 'twilio',
          providerMessageId: message.providerMessageId ?? 'unknown',
          state: 'delivered',
          occurredAt: NOW,
          failureCode: null,
          failureReason: null,
        },
      ],
      suppressions: [],
    };

    const first = await fixture.webhook.handle({
      provider: 'twilio',
      rawBody: Buffer.from('MessageStatus=delivered'),
      headers: {},
      url: 'https://api.example.test/outreach/webhooks/twilio',
    });
    expect(first).toMatchObject({ processed: 1, duplicated: false });
    expect(fixture.messages.messages.get(message.id)?.status).toBe('delivered');

    const replay = await fixture.webhook.handle({
      provider: 'twilio',
      rawBody: Buffer.from('MessageStatus=delivered'),
      headers: {},
      url: 'https://api.example.test/outreach/webhooks/twilio',
    });
    expect(replay).toMatchObject({ duplicated: true, processed: 0 });
  });

  it('stops the cadence and cancels queued touches when a homeowner replies', async () => {
    const fixture = await createFixture();
    const message = await sentMessage(fixture);

    fixture.clock.now = new Date('2026-06-15T02:00:00.000Z');
    const deferred = await fixture.trigger.handle(TENANT_ID, {
      leadId: LEAD_ID,
      channel: 'sms',
      body: 'One more thing',
      idempotencyKey: 'manual:deferred-before-reply',
    });
    expect(deferred.message.status).toBe('queued');
    fixture.clock.now = NOW;

    fixture.gateway.webhook = {
      provider: 'twilio',
      eventId: 'twilio:reply-1',
      deliveries: [
        {
          provider: 'twilio',
          providerMessageId: message.providerMessageId ?? 'unknown',
          state: 'replied',
          occurredAt: NOW,
          failureCode: null,
          failureReason: null,
        },
      ],
      suppressions: [],
    };

    await fixture.webhook.handle({
      provider: 'twilio',
      rawBody: Buffer.from('Body=Yes please'),
      headers: {},
      url: 'https://api.example.test/outreach/webhooks/twilio',
    });

    expect(fixture.messages.messages.get(message.id)?.status).toBe('replied');
    expect(fixture.messages.messages.get(deferred.message.id)?.status).toBe('failed');
    expect(fixture.messages.messages.get(deferred.message.id)?.failureCode).toBe(
      'CANCELLED_BY_REPLY',
    );
    const enrollment = [...fixture.sequences.enrollments.values()][0];
    expect(enrollment?.status).toBe('stopped');
    expect(enrollment?.stoppedReason).toBe('reply-received');
  });

  it('records an opt-out against the tenant that last messaged the recipient', async () => {
    const fixture = await createFixture();
    await sentMessage(fixture);
    fixture.gateway.webhook = {
      provider: 'twilio',
      eventId: 'twilio:stop-1',
      deliveries: [],
      suppressions: [
        {
          channel: 'sms',
          recipient: '+447700900123',
          reason: 'stop_keyword',
          occurredAt: NOW,
          providerMessageId: null,
        },
      ],
    };

    const result = await fixture.webhook.handle({
      provider: 'twilio',
      rawBody: Buffer.from('Body=STOP'),
      headers: {},
      url: 'https://api.example.test/outreach/webhooks/twilio',
    });

    expect(result.suppressed).toBe(1);
    expect(await fixture.deliveries.isSuppressed(TENANT_ID, 'sms', '+447700900123')).toBe(true);
  });

  it('ignores a receipt for a message it has never seen', async () => {
    const fixture = await createFixture();
    fixture.gateway.webhook = {
      provider: 'sendgrid',
      eventId: 'sendgrid:unknown',
      deliveries: [
        {
          provider: 'sendgrid',
          providerMessageId: 'missing',
          state: 'delivered',
          occurredAt: NOW,
          failureCode: null,
          failureReason: null,
        },
      ],
      suppressions: [],
    };

    const result = await fixture.webhook.handle({
      provider: 'sendgrid',
      rawBody: Buffer.from('[]'),
      headers: {},
      url: 'https://api.example.test/outreach/webhooks/sendgrid',
    });
    expect(result.ignored).toBe(1);
    expect(result.processed).toBe(0);
  });
});

describe('lead-scored consumer', () => {
  it('processes a valid event and ignores a lead-less one', async () => {
    const valid = scoredEvent();
    const leadless: InboundEventRecord = {
      ...scoredEvent(),
      id: '99999999-9999-4999-8999-999999999999',
      payload: { ...scoredEvent().payload, leadId: null },
    };
    const fixture = await createFixture({ events: [valid, leadless] });

    const summary = await fixture.consumer.consumeOnce();
    expect(summary).toMatchObject({ claimed: 2, processed: 1, ignored: 1, invalid: 0, failed: 0 });
    expect(fixture.events.receipts.get(valid.id)?.status).toBe('processed');
    expect(fixture.events.receipts.get(leadless.id)?.outcome).toBe('ignored');
  });

  it('completes a malformed event instead of retrying it forever', async () => {
    const malformed: InboundEventRecord = {
      ...scoredEvent(),
      payload: { tenantId: TENANT_ID },
    };
    const fixture = await createFixture({ events: [malformed] });

    const summary = await fixture.consumer.consumeOnce();
    expect(summary.invalid).toBe(1);
    expect(fixture.events.receipts.get(malformed.id)?.status).toBe('processed');
  });

  it('rejects an event whose envelope tenant does not match its payload', async () => {
    const mismatched: InboundEventRecord = {
      ...scoredEvent(),
      tenantId: SECOND_TENANT_ID,
    };
    const fixture = await createFixture({ events: [mismatched] });

    const summary = await fixture.consumer.consumeOnce();
    expect(summary.invalid).toBe(1);
  });
});
