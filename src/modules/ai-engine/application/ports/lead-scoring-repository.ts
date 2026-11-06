import type { LeadAssessment } from '../../domain/lead-assessment.js';
import type { ScoringConfiguration } from '../../domain/scoring-configuration.js';

/**
 * Durable integration event written to `shared.outbox_events` in the same
 * transaction as the business change it describes. The relay is a platform
 * concern; the module only owns the atomic write.
 */
export interface OutboxEventRecord {
  readonly tenantId: string;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly occurredAt: Date;
}

export type EvaluationSaveOutcome =
  | { readonly status: 'created'; readonly assessment: LeadAssessment }
  | { readonly status: 'duplicate'; readonly assessment: LeadAssessment };

export interface AnalyticsCount {
  readonly key: string;
  readonly count: number;
  readonly averageScore: number;
}

export interface LeadAnalyticsSnapshot {
  readonly totalEvaluations: number;
  readonly scoredLeads: number;
  readonly averageScore: number;
  readonly warmth: readonly AnalyticsCount[];
  readonly qualification: readonly AnalyticsCount[];
  readonly propertyType: readonly AnalyticsCount[];
  readonly timeline: readonly AnalyticsCount[];
}

/**
 * Persistence port owned by the ai-engine application layer.
 *
 * All reads and writes are tenant-scoped. The Postgres adapter touches only
 * `ai_engine.*` plus the platform-owned `shared.outbox_events` table.
 */
export interface LeadScoringRepository {
  /** Returns `undefined` when the tenant has never saved custom settings. */
  findConfiguration(tenantId: string): Promise<ScoringConfiguration | undefined>;

  /**
   * Applies an optimistic-concurrency update. Returns `undefined` when the
   * stored version no longer matches `expectedVersion`; the caller maps that to
   * a 409 rather than silently overwriting another administrator's change.
   */
  saveConfiguration(
    configuration: ScoringConfiguration,
    expectedVersion: number,
    outbox: OutboxEventRecord,
  ): Promise<ScoringConfiguration | undefined>;

  findEvaluation(tenantId: string, evaluationId: string): Promise<LeadAssessment | undefined>;

  findEvaluationByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<LeadAssessment | undefined>;

  /**
   * Inserts the assessment and its outbox event atomically. A duplicate
   * `(tenant_id, idempotency_key)` returns the existing record without writing a
   * second event, which makes client retries safe.
   */
  saveEvaluation(
    assessment: LeadAssessment,
    outbox: OutboxEventRecord,
  ): Promise<EvaluationSaveOutcome>;

  listEvaluations(tenantId: string, limit: number): Promise<readonly LeadAssessment[]>;

  summarize(tenantId: string, since: Date): Promise<LeadAnalyticsSnapshot>;
}
