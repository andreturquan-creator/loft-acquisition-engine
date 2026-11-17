import { describe, expect, it } from 'vitest';
import { Appointment, type AppointmentSnapshot } from '../../src/modules/crm/domain/appointment.js';
import { Deal } from '../../src/modules/crm/domain/deal.js';
import { LeadPipeline } from '../../src/modules/crm/domain/pipeline.js';
import { Quotation } from '../../src/modules/crm/domain/quotation.js';
import { AppError } from '../../src/shared/index.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-11-08T10:00:00.000Z');

function pipeline(): LeadPipeline {
  return LeadPipeline.project({
    tenantId: TENANT_ID,
    leadId: LEAD_ID,
    source: 'website',
    campaignKey: 'summer-dormers',
    capturedAt: NOW,
    now: NOW,
  });
}

describe('lead pipeline', () => {
  it('projects a new lead into the new stage with its attribution', () => {
    const projected = pipeline();

    expect(projected.stage).toBe('new');
    expect(projected.source).toBe('website');
    expect(projected.campaignKey).toBe('summer-dormers');
    expect(projected.isOpen()).toBe(true);
  });

  it('allows the documented commercial journey', () => {
    const stage = pipeline()
      .transition('qualified', NOW)
      .transition('appointment_booked', NOW)
      .transition('quoted', NOW)
      .transition('won', NOW);

    expect(stage.stage).toBe('won');
    expect(stage.isOpen()).toBe(false);
  });

  it('rejects a backwards transition with a conflict', () => {
    const qualified = pipeline().transition('qualified', NOW);

    expect(() => qualified.transition('new', NOW)).toThrowError(AppError);
    try {
      qualified.transition('new', NOW);
    } catch (error) {
      expect((error as AppError).statusCode).toBe(409);
      expect((error as AppError).code).toBe('INVALID_STAGE_TRANSITION');
    }
  });

  it('treats winning and losing as terminal', () => {
    const won = pipeline().transition('won', NOW);
    expect(() => won.transition('lost', NOW)).toThrowError(/cannot move from won to lost/);

    const lost = pipeline().transition('lost', NOW);
    expect(() => lost.transition('qualified', NOW)).toThrowError(/cannot move from lost/);
  });

  it('returns the same instance when the stage is unchanged', () => {
    const current = pipeline();
    expect(current.transition('new', NOW)).toBe(current);
  });

  it('rejects an invalid source at the boundary', () => {
    expect(() =>
      LeadPipeline.project({
        tenantId: TENANT_ID,
        leadId: LEAD_ID,
        source: 'carrier-pigeon',
        capturedAt: NOW,
        now: NOW,
      }),
    ).toThrowError(/invalid source/);
  });
});

function appointmentSnapshot(overrides: Partial<AppointmentSnapshot> = {}): AppointmentSnapshot {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    tenantId: TENANT_ID,
    leadId: LEAD_ID,
    kind: 'site_survey',
    status: 'scheduled',
    scheduledFor: new Date('2026-11-20T09:00:00.000Z'),
    durationMinutes: 60,
    location: '12 Elm Road, London',
    notes: 'Access via side gate',
    assignedUserId: null,
    createdBy: '11111111-1111-4111-8111-111111111111',
    completedAt: null,
    cancelledAt: null,
    cancellationReason: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('appointment lifecycle', () => {
  it('books a survey and then completes it', () => {
    const created = Appointment.create({
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      scheduledFor: new Date('2026-11-20T09:00:00.000Z'),
      createdBy: 'owner',
      now: NOW,
    });

    expect(created.status).toBe('scheduled');
    const completed = created.complete(new Date('2026-11-20T10:00:00.000Z'));
    expect(completed.status).toBe('completed');
    expect(completed.completedAt).toEqual(new Date('2026-11-20T10:00:00.000Z'));
  });

  it('refuses to change a closed appointment', () => {
    const completed = Appointment.reconstitute(
      appointmentSnapshot({ status: 'completed', completedAt: NOW }),
    );

    expect(() => completed.cancel('too late', NOW)).toThrowError(/cannot be changed/);
    expect(() => completed.reschedule(NOW, 60, NOW)).toThrowError(/cannot be changed/);
  });

  it('records a cancellation reason', () => {
    const cancelled = Appointment.create({
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      scheduledFor: new Date('2026-11-20T09:00:00.000Z'),
      createdBy: 'owner',
      now: NOW,
    }).cancel('Homeowner postponed', NOW);

    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancellationReason).toBe('Homeowner postponed');
  });

  it('rejects a duration outside the operational range', () => {
    expect(() =>
      Appointment.create({
        id: '22222222-2222-4222-8222-222222222222',
        tenantId: TENANT_ID,
        leadId: LEAD_ID,
        scheduledFor: NOW,
        durationMinutes: 5,
        createdBy: 'owner',
        now: NOW,
      }),
    ).toThrowError(/durationMinutes/);
  });
});

describe('quotation lifecycle', () => {
  function quotation(): Quotation {
    return Quotation.create({
      id: '33333333-3333-4333-8333-333333333333',
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      reference: 'Q-2026-001',
      amountCents: 4_500_000,
      createdBy: 'owner',
      now: NOW,
    });
  }

  it('sends and accepts a priced proposal', () => {
    const accepted = quotation().send(NOW).accept(NOW);

    expect(accepted.status).toBe('accepted');
    expect(accepted.amountCents).toBe(4_500_000);
    expect(accepted.acceptedAt).toEqual(NOW);
  });

  it('cannot accept a draft that was never sent', () => {
    expect(() => quotation().accept(NOW)).toThrowError(/cannot move from draft to accepted/);
  });

  it('rejects an unsafe reference and an out-of-range amount', () => {
    expect(() =>
      Quotation.create({
        id: '33333333-3333-4333-8333-333333333333',
        tenantId: TENANT_ID,
        leadId: LEAD_ID,
        reference: 'Q 2026/001 !',
        amountCents: 100,
        createdBy: 'owner',
        now: NOW,
      }),
    ).toThrowError(/reference/);

    expect(() =>
      Quotation.create({
        id: '33333333-3333-4333-8333-333333333333',
        tenantId: TENANT_ID,
        leadId: LEAD_ID,
        reference: 'Q-1',
        amountCents: 500_000_000,
        createdBy: 'owner',
        now: NOW,
      }),
    ).toThrowError(/amountCents/);
  });
});

describe('deal lifecycle', () => {
  function deal(): Deal {
    return Deal.create({
      id: '44444444-4444-4444-8444-444444444444',
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      quotationId: '33333333-3333-4333-8333-333333333333',
      valueCents: 4_500_000,
      createdBy: 'owner',
      now: NOW,
    });
  }

  it('marks a deal won and records the value', () => {
    const won = deal().win(NOW);

    expect(won.status).toBe('won');
    expect(won.valueCents).toBe(4_500_000);
    expect(won.wonAt).toEqual(NOW);
  });

  it('records a loss reason', () => {
    const lost = deal().lose('Chose a cheaper quote', NOW);

    expect(lost.status).toBe('lost');
    expect(lost.lossReason).toBe('Chose a cheaper quote');
  });

  it('does not allow a won deal to be lost', () => {
    expect(() => deal().win(NOW).lose('changed mind', NOW)).toThrowError(/cannot be changed/);
  });
});
