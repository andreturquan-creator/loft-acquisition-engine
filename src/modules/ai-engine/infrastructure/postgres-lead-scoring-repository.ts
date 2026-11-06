import { AppError } from '../../../shared/index.js';
import type { Database, DatabaseExecutor } from '../../../shared/ports/database.js';
import type {
  AnalyticsCount,
  EvaluationSaveOutcome,
  LeadAnalyticsSnapshot,
  LeadScoringRepository,
  OutboxEventRecord,
} from '../application/ports/lead-scoring-repository.js';
import { LeadAssessment, type LeadAssessmentSnapshot } from '../domain/lead-assessment.js';
import {
  SCORING_ENGINE,
  SCORING_RUBRIC_VERSION,
  isBudgetBand,
  isLeadWarmth,
  isPropertyType,
  isQualification,
  isTimeline,
  type BudgetBand,
  type LeadWarmth,
  type PropertyType,
  type Qualification,
  type ScoreBreakdown,
  type ScoreComponent,
  type Timeline,
} from '../domain/scoring.js';
import {
  ScoringConfiguration,
  type ScoringConfigurationSnapshot,
} from '../domain/scoring-configuration.js';

const CONFIGURATION_COLUMNS = `tenant_id, version, property_weight, timeline_weight, budget_weight,
  hot_threshold, warm_threshold, cool_threshold, qualified_threshold, nurture_threshold, updated_at`;

const EVALUATION_COLUMNS = `id, tenant_id, lead_id, model, prompt_version, score, qualification,
  rationale, warmth, confidence, property_type, timeline, budget_cents, budget_band, breakdown,
  configuration_version, request_hash, idempotency_key, created_at`;

interface ConfigurationRow extends Record<string, unknown> {
  readonly tenant_id: string;
  readonly version: number | string;
  readonly property_weight: number | string;
  readonly timeline_weight: number | string;
  readonly budget_weight: number | string;
  readonly hot_threshold: number | string;
  readonly warm_threshold: number | string;
  readonly cool_threshold: number | string;
  readonly qualified_threshold: number | string;
  readonly nurture_threshold: number | string;
  readonly updated_at: Date | string;
}

interface EvaluationRow extends Record<string, unknown> {
  readonly id: string;
  readonly tenant_id: string;
  readonly lead_id: string | null;
  readonly score: number | string;
  readonly qualification: string;
  readonly rationale: string;
  readonly warmth: string;
  readonly confidence: number | string;
  readonly property_type: string;
  readonly timeline: string;
  readonly budget_cents: number | string | null;
  readonly budget_band: string;
  readonly breakdown: unknown;
  readonly configuration_version: number | string;
  readonly request_hash: string;
  readonly idempotency_key: string | null;
  readonly created_at: Date | string;
}

interface SummaryRow extends Record<string, unknown> {
  readonly total_evaluations: number | string;
  readonly average_score: number | string;
  readonly scored_leads: number | string;
  readonly hot_count: number | string;
  readonly hot_average: number | string;
  readonly warm_count: number | string;
  readonly warm_average: number | string;
  readonly cool_count: number | string;
  readonly cool_average: number | string;
  readonly cold_count: number | string;
  readonly cold_average: number | string;
  readonly qualified_count: number | string;
  readonly qualified_average: number | string;
  readonly nurture_count: number | string;
  readonly nurture_average: number | string;
  readonly disqualified_count: number | string;
  readonly disqualified_average: number | string;
}

interface BucketRow extends Record<string, unknown> {
  readonly key: string;
  readonly count: number | string;
  readonly average_score: number | string;
}

function dataCorruption(field: string): AppError {
  return new AppError(`Stored lead scoring record has an invalid ${field}`, {
    statusCode: 500,
    code: 'LEAD_SCORING_DATA_CORRUPT',
    details: { field },
  });
}

function toNumber(value: unknown, field: string): number {
  const candidate =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;

  if (!Number.isFinite(candidate)) {
    throw dataCorruption(field);
  }
  return candidate;
}

function toInteger(value: unknown, field: string): number {
  const candidate = toNumber(value, field);
  if (!Number.isSafeInteger(candidate)) {
    throw dataCorruption(field);
  }
  return candidate;
}

function toDate(value: unknown, field: string): Date {
  if (!(value instanceof Date) && typeof value !== 'string') {
    throw dataCorruption(field);
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw dataCorruption(field);
  }
  return date;
}

function toRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw dataCorruption(field);
  }
  return value as Record<string, unknown>;
}

function toPropertyType(value: string): PropertyType {
  if (!isPropertyType(value)) {
    throw dataCorruption('property_type');
  }
  return value;
}

function toTimeline(value: string): Timeline {
  if (!isTimeline(value)) {
    throw dataCorruption('timeline');
  }
  return value;
}

function toBudgetBand(value: string): BudgetBand {
  if (!isBudgetBand(value)) {
    throw dataCorruption('budget_band');
  }
  return value;
}

function toLeadWarmth(value: string): LeadWarmth {
  if (!isLeadWarmth(value)) {
    throw dataCorruption('warmth');
  }
  return value;
}

function toQualification(value: string): Qualification {
  if (!isQualification(value)) {
    throw dataCorruption('qualification');
  }
  return value;
}

function parseComponent(value: unknown, field: string): ScoreComponent {
  const object = toRecord(value, field);
  return {
    weight: toNumber(object.weight, `${field}.weight`),
    rating: toNumber(object.rating, `${field}.rating`),
    points: toNumber(object.points, `${field}.points`),
  };
}

function parseBreakdown(value: unknown): ScoreBreakdown {
  const object = toRecord(value, 'breakdown');
  return {
    propertyType: parseComponent(object.propertyType, 'breakdown.propertyType'),
    timeline: parseComponent(object.timeline, 'breakdown.timeline'),
    budget: parseComponent(object.budget, 'breakdown.budget'),
  };
}

function mapConfiguration(row: ConfigurationRow): ScoringConfiguration {
  const snapshot: ScoringConfigurationSnapshot = {
    tenantId: row.tenant_id,
    version: toInteger(row.version, 'version'),
    weights: {
      propertyType: toInteger(row.property_weight, 'property_weight'),
      timeline: toInteger(row.timeline_weight, 'timeline_weight'),
      budget: toInteger(row.budget_weight, 'budget_weight'),
    },
    warmthThresholds: {
      hot: toInteger(row.hot_threshold, 'hot_threshold'),
      warm: toInteger(row.warm_threshold, 'warm_threshold'),
      cool: toInteger(row.cool_threshold, 'cool_threshold'),
    },
    qualificationThresholds: {
      qualified: toInteger(row.qualified_threshold, 'qualified_threshold'),
      nurture: toInteger(row.nurture_threshold, 'nurture_threshold'),
    },
    updatedAt: toDate(row.updated_at, 'updated_at'),
  };

  return ScoringConfiguration.reconstitute(snapshot);
}

function mapEvaluation(row: EvaluationRow): LeadAssessment {
  const snapshot: LeadAssessmentSnapshot = {
    id: row.id,
    tenantId: row.tenant_id,
    leadId: row.lead_id,
    propertyType: toPropertyType(row.property_type),
    timeline: toTimeline(row.timeline),
    budgetCents: row.budget_cents === null ? null : toInteger(row.budget_cents, 'budget_cents'),
    budgetBand: toBudgetBand(row.budget_band),
    score: toInteger(row.score, 'score'),
    confidence: toInteger(row.confidence, 'confidence'),
    warmth: toLeadWarmth(row.warmth),
    qualification: toQualification(row.qualification),
    breakdown: parseBreakdown(row.breakdown),
    rationale: row.rationale,
    configurationVersion: toInteger(row.configuration_version, 'configuration_version'),
    requestHash: row.request_hash,
    idempotencyKey: row.idempotency_key,
    evaluatedAt: toDate(row.created_at, 'created_at'),
  };

  return LeadAssessment.reconstitute(snapshot);
}

function mapBuckets(rows: readonly BucketRow[]): readonly AnalyticsCount[] {
  return rows.map((row) => ({
    key: row.key,
    count: toInteger(row.count, 'bucket.count'),
    averageScore: toNumber(row.average_score, 'bucket.average_score'),
  }));
}

/**
 * ai-engine-owned PostgreSQL adapter.
 *
 * Every statement is parameterized and touches only `ai_engine.*`, plus the
 * platform-owned `shared.outbox_events` table. All tenant-scoped access paths
 * include `tenant_id`; writes and their outbox events share one transaction.
 */
export class PostgresLeadScoringRepository implements LeadScoringRepository {
  constructor(private readonly database: Database) {}

  async findConfiguration(tenantId: string): Promise<ScoringConfiguration | undefined> {
    const result = await this.database.query<ConfigurationRow>(
      `SELECT ${CONFIGURATION_COLUMNS}
       FROM ai_engine.scoring_configurations
       WHERE tenant_id = $1
       LIMIT 1`,
      [tenantId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapConfiguration(row);
  }

  async saveConfiguration(
    configuration: ScoringConfiguration,
    expectedVersion: number,
    outbox: OutboxEventRecord,
  ): Promise<ScoringConfiguration | undefined> {
    return this.database.transaction(async (transaction) => {
      const parameters = [
        configuration.tenantId,
        configuration.weights.propertyType,
        configuration.weights.timeline,
        configuration.weights.budget,
        configuration.warmthThresholds.hot,
        configuration.warmthThresholds.warm,
        configuration.warmthThresholds.cool,
        configuration.qualificationThresholds.qualified,
        configuration.qualificationThresholds.nurture,
      ];

      // Update first: an INSERT cannot target a row that already exists without
      // a source row, so this is the only branch that can bump a stored version.
      const updated = await transaction.query<ConfigurationRow>(
        `UPDATE ai_engine.scoring_configurations
         SET version = version + 1,
             property_weight = $2,
             timeline_weight = $3,
             budget_weight = $4,
             hot_threshold = $5,
             warm_threshold = $6,
             cool_threshold = $7,
             qualified_threshold = $8,
             nurture_threshold = $9,
             updated_at = now()
         WHERE tenant_id = $1 AND version = $10
         RETURNING ${CONFIGURATION_COLUMNS}`,
        [...parameters, expectedVersion],
      );

      let row = updated.rows[0];

      if (row === undefined) {
        // Only the implicit default (version 0) may create the first row. A
        // caller that expected a persisted version and lost the race gets a
        // conflict instead of an accidental insert.
        if (expectedVersion !== 0) {
          return undefined;
        }

        const inserted = await transaction.query<ConfigurationRow>(
          `INSERT INTO ai_engine.scoring_configurations (
             tenant_id, version, property_weight, timeline_weight, budget_weight,
             hot_threshold, warm_threshold, cool_threshold, qualified_threshold, nurture_threshold
           )
           VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (tenant_id) DO NOTHING
           RETURNING ${CONFIGURATION_COLUMNS}`,
          parameters,
        );
        row = inserted.rows[0];
      }

      if (row === undefined) {
        return undefined;
      }

      await this.insertOutbox(transaction, outbox);
      return mapConfiguration(row);
    });
  }

  async findEvaluation(
    tenantId: string,
    evaluationId: string,
  ): Promise<LeadAssessment | undefined> {
    const result = await this.database.query<EvaluationRow>(
      `SELECT ${EVALUATION_COLUMNS}
       FROM ai_engine.evaluations
       WHERE tenant_id = $1 AND id = $2
       LIMIT 1`,
      [tenantId, evaluationId],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapEvaluation(row);
  }

  async findEvaluationByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<LeadAssessment | undefined> {
    const result = await this.database.query<EvaluationRow>(
      `SELECT ${EVALUATION_COLUMNS}
       FROM ai_engine.evaluations
       WHERE tenant_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [tenantId, idempotencyKey],
    );

    const row = result.rows[0];
    return row === undefined ? undefined : mapEvaluation(row);
  }

  async saveEvaluation(
    assessment: LeadAssessment,
    outbox: OutboxEventRecord,
  ): Promise<EvaluationSaveOutcome> {
    const breakdown = JSON.stringify(assessment.breakdown);

    return this.database.transaction(async (transaction) => {
      const result = await transaction.query<EvaluationRow>(
        `INSERT INTO ai_engine.evaluations (
           id, tenant_id, lead_id, model, prompt_version, score, qualification, rationale,
           warmth, confidence, property_type, timeline, budget_cents, budget_band, breakdown,
           configuration_version, request_hash, idempotency_key, created_at
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb,
           $16, $17, $18, $19
         )
         ON CONFLICT (tenant_id, idempotency_key)
           WHERE idempotency_key IS NOT NULL
           DO NOTHING
         RETURNING ${EVALUATION_COLUMNS}`,
        [
          assessment.id,
          assessment.tenantId,
          assessment.leadId,
          SCORING_ENGINE,
          SCORING_RUBRIC_VERSION,
          assessment.score,
          assessment.qualification,
          assessment.rationale,
          assessment.warmth,
          assessment.confidence,
          assessment.propertyType,
          assessment.timeline,
          assessment.budgetCents,
          assessment.budgetBand,
          breakdown,
          assessment.configurationVersion,
          assessment.requestHash,
          assessment.idempotencyKey,
          assessment.evaluatedAt,
        ],
      );

      const row = result.rows[0];
      if (row !== undefined) {
        await this.insertOutbox(transaction, outbox);
        return { status: 'created', assessment: mapEvaluation(row) };
      }

      const idempotencyKey = assessment.idempotencyKey;
      if (idempotencyKey === null) {
        throw new AppError('Lead evaluation insert did not return a row', {
          statusCode: 500,
          code: 'LEAD_ASSESSMENT_WRITE_FAILED',
        });
      }

      const existing = await transaction.query<EvaluationRow>(
        `SELECT ${EVALUATION_COLUMNS}
         FROM ai_engine.evaluations
         WHERE tenant_id = $1 AND idempotency_key = $2
         LIMIT 1`,
        [assessment.tenantId, idempotencyKey],
      );
      const existingRow = existing.rows[0];
      if (existingRow === undefined) {
        throw new AppError('Idempotent evaluation could not be resolved', {
          statusCode: 500,
          code: 'LEAD_ASSESSMENT_WRITE_FAILED',
        });
      }

      return { status: 'duplicate', assessment: mapEvaluation(existingRow) };
    });
  }

  async listEvaluations(tenantId: string, limit: number): Promise<readonly LeadAssessment[]> {
    const result = await this.database.query<EvaluationRow>(
      `SELECT ${EVALUATION_COLUMNS}
       FROM ai_engine.evaluations
       WHERE tenant_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [tenantId, limit],
    );

    return result.rows.map(mapEvaluation);
  }

  async summarize(tenantId: string, since: Date): Promise<LeadAnalyticsSnapshot> {
    const totals = await this.database.query<SummaryRow>(
      `SELECT
         count(*)::int AS total_evaluations,
         coalesce(avg(score), 0)::float8 AS average_score,
         count(DISTINCT lead_id)::int AS scored_leads,
         count(*) FILTER (WHERE warmth = 'hot')::int AS hot_count,
         coalesce(avg(score) FILTER (WHERE warmth = 'hot'), 0)::float8 AS hot_average,
         count(*) FILTER (WHERE warmth = 'warm')::int AS warm_count,
         coalesce(avg(score) FILTER (WHERE warmth = 'warm'), 0)::float8 AS warm_average,
         count(*) FILTER (WHERE warmth = 'cool')::int AS cool_count,
         coalesce(avg(score) FILTER (WHERE warmth = 'cool'), 0)::float8 AS cool_average,
         count(*) FILTER (WHERE warmth = 'cold')::int AS cold_count,
         coalesce(avg(score) FILTER (WHERE warmth = 'cold'), 0)::float8 AS cold_average,
         count(*) FILTER (WHERE qualification = 'qualified')::int AS qualified_count,
         coalesce(avg(score) FILTER (WHERE qualification = 'qualified'), 0)::float8 AS qualified_average,
         count(*) FILTER (WHERE qualification = 'nurture')::int AS nurture_count,
         coalesce(avg(score) FILTER (WHERE qualification = 'nurture'), 0)::float8 AS nurture_average,
         count(*) FILTER (WHERE qualification = 'disqualified')::int AS disqualified_count,
         coalesce(avg(score) FILTER (WHERE qualification = 'disqualified'), 0)::float8 AS disqualified_average
       FROM ai_engine.evaluations
       WHERE tenant_id = $1 AND created_at >= $2`,
      [tenantId, since],
    );

    const totalRow = totals.rows[0];
    if (totalRow === undefined) {
      throw dataCorruption('summary');
    }

    const [propertyResult, timelineResult] = await Promise.all([
      this.database.query<BucketRow>(
        `SELECT property_type AS key, count(*)::int AS count,
                coalesce(avg(score), 0)::float8 AS average_score
         FROM ai_engine.evaluations
         WHERE tenant_id = $1 AND created_at >= $2
         GROUP BY property_type
         ORDER BY count DESC, key ASC`,
        [tenantId, since],
      ),
      this.database.query<BucketRow>(
        `SELECT timeline AS key, count(*)::int AS count,
                coalesce(avg(score), 0)::float8 AS average_score
         FROM ai_engine.evaluations
         WHERE tenant_id = $1 AND created_at >= $2
         GROUP BY timeline
         ORDER BY count DESC, key ASC`,
        [tenantId, since],
      ),
    ]);

    return {
      totalEvaluations: toInteger(totalRow.total_evaluations, 'total_evaluations'),
      scoredLeads: toInteger(totalRow.scored_leads, 'scored_leads'),
      averageScore: toNumber(totalRow.average_score, 'average_score'),
      warmth: [
        {
          key: 'hot',
          count: toInteger(totalRow.hot_count, 'hot_count'),
          averageScore: toNumber(totalRow.hot_average, 'hot_average'),
        },
        {
          key: 'warm',
          count: toInteger(totalRow.warm_count, 'warm_count'),
          averageScore: toNumber(totalRow.warm_average, 'warm_average'),
        },
        {
          key: 'cool',
          count: toInteger(totalRow.cool_count, 'cool_count'),
          averageScore: toNumber(totalRow.cool_average, 'cool_average'),
        },
        {
          key: 'cold',
          count: toInteger(totalRow.cold_count, 'cold_count'),
          averageScore: toNumber(totalRow.cold_average, 'cold_average'),
        },
      ],
      qualification: [
        {
          key: 'qualified',
          count: toInteger(totalRow.qualified_count, 'qualified_count'),
          averageScore: toNumber(totalRow.qualified_average, 'qualified_average'),
        },
        {
          key: 'nurture',
          count: toInteger(totalRow.nurture_count, 'nurture_count'),
          averageScore: toNumber(totalRow.nurture_average, 'nurture_average'),
        },
        {
          key: 'disqualified',
          count: toInteger(totalRow.disqualified_count, 'disqualified_count'),
          averageScore: toNumber(totalRow.disqualified_average, 'disqualified_average'),
        },
      ],
      propertyType: mapBuckets(propertyResult.rows),
      timeline: mapBuckets(timelineResult.rows),
    };
  }

  private async insertOutbox(
    transaction: DatabaseExecutor,
    outbox: OutboxEventRecord,
  ): Promise<void> {
    await transaction.query(
      `INSERT INTO shared.outbox_events (tenant_id, event_type, payload, occurred_at)
       VALUES ($1, $2, $3::jsonb, $4)`,
      [
        outbox.tenantId,
        outbox.eventType,
        JSON.stringify(outbox.payload) ?? '{}',
        outbox.occurredAt,
      ],
    );
  }
}
