import type { Logger } from '../../../shared/index.js';
import { OUTREACH_EVENT_TYPES } from './outreach-events.js';
import type { SequenceRepository } from './ports/sequence-repository.js';

/**
 * Ends every active cadence for a lead.
 *
 * A reply, an opt-out or a terminal delivery failure must stop the whole
 * cadence, not just the message that triggered it; otherwise the next scheduled
 * touch would ignore the homeowner's signal.
 */
export async function stopCadenceForLead(input: {
  readonly sequences: SequenceRepository;
  readonly tenantId: string;
  readonly leadId: string;
  readonly reason: string;
  readonly now: Date;
  readonly logger?: Logger;
}): Promise<number> {
  const enrollments = await input.sequences.listActiveEnrollmentsForLead(
    input.tenantId,
    input.leadId,
  );

  let stopped = 0;
  for (const enrollment of enrollments) {
    const next = enrollment.stop(input.reason, input.now);
    if (next === enrollment) {
      continue;
    }
    const saved = await input.sequences.saveEnrollment(enrollment, next, {
      tenantId: input.tenantId,
      eventType: OUTREACH_EVENT_TYPES.sequenceStopped,
      payload: {
        enrollmentId: next.id,
        tenantId: input.tenantId,
        leadId: input.leadId,
        sequenceId: next.sequenceId,
        reason: input.reason,
      },
      occurredAt: input.now,
    });
    if (saved !== undefined) {
      stopped += 1;
    }
  }

  if (stopped > 0) {
    input.logger?.info(
      { tenantId: input.tenantId, leadId: input.leadId, reason: input.reason, stopped },
      'outreach cadence stopped',
    );
  }
  return stopped;
}
