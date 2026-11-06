import type { Logger } from '../../../shared/index.js';
import type { ProcessDueSequencesHandler } from './commands/process-due-sequences.handler.js';
import type { DispatchDueMessagesHandler } from './commands/dispatch-messages.handler.js';
import type { ConsumerRunSummary, LeadScoredEventConsumer } from './lead-scored-consumer.js';
import type { DispatchSummaryView } from './views.js';

export interface SchedulerRunResult {
  readonly events: ConsumerRunSummary | null;
  readonly sequences: Awaited<ReturnType<ProcessDueSequencesHandler['handle']>>;
  readonly dispatch: DispatchSummaryView;
}

export interface SchedulerRunOptions {
  /** Restricts cadence advancement and dispatch to one tenant. */
  readonly tenantId?: string;
}

/**
 * One tick of the outreach engine: consume scored-lead events, queue due
 * sequence steps, then dispatch everything that is due.
 *
 * The order matters. Consuming first means a fresh lead's first touch is queued
 * before dispatch runs, so a single tick can deliver an instant response rather
 * than waiting for the next interval.
 */
export class OutreachScheduler {
  constructor(
    private readonly consumer: LeadScoredEventConsumer,
    private readonly sequences: ProcessDueSequencesHandler,
    private readonly dispatcher: DispatchDueMessagesHandler,
    private readonly logger: Logger,
  ) {}

  async runOnce(options: SchedulerRunOptions = {}): Promise<SchedulerRunResult> {
    // Inbound integration events are not tenant-partitioned; a tenant-scoped run
    // must not consume another tenant's events out of order.
    const events = options.tenantId === undefined ? await this.consumer.consumeOnce() : null;

    const sequences = await this.sequences.handle(
      options.tenantId === undefined ? {} : { tenantId: options.tenantId },
    );
    const dispatch = await this.dispatcher.dispatchDue(
      options.tenantId === undefined ? {} : { tenantId: options.tenantId },
    );

    const result: SchedulerRunResult = { events, sequences, dispatch };
    if (events !== null && (events.claimed > 0 || dispatch.claimed > 0)) {
      this.logger.debug(
        {
          eventsClaimed: events.claimed,
          enrollmentScheduled: sequences.queued,
          messagesDispatched: dispatch.claimed,
        },
        'outreach scheduler tick completed',
      );
    }
    return result;
  }
}
