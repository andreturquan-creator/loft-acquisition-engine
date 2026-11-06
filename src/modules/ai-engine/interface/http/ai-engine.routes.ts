import { Router } from 'express';
import { z } from 'zod';
import {
  AppError,
  PERMISSIONS,
  authenticatedTenantId,
  permitAllGuards,
  type RequestAuthorizationGuards,
} from '../../../../shared/index.js';
import type { ScoreLeadCommand } from '../../application/commands/score-lead.handler.js';
import type { LeadScoringService } from '../../application/lead-scoring-service.js';
import type {
  AnalyticsBucketView,
  LeadAnalyticsSummary,
  LeadAssessmentView,
  ScoreComponentView,
  ScoringConfigurationView,
} from '../../application/views.js';
import { MAX_BUDGET_CENTS, TIMELINES } from '../../domain/scoring.js';

const EvaluationIdSchema = z.string().uuid();
const TimelineSchema = z.enum(TIMELINES);
const PropertyTypeSchema = z.string().trim().min(1).max(80);
const BudgetSchema = z.number().int().min(0).max(MAX_BUDGET_CENTS);
const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/);

const ScoreLeadBody = z
  .object({
    leadId: z.string().uuid().nullish(),
    propertyType: PropertyTypeSchema.optional(),
    timeline: TimelineSchema,
    budgetCents: BudgetSchema.nullish(),
  })
  .strict();

const ThresholdWeightsSchema = z
  .object({
    propertyType: z.number().int().min(0).max(100),
    timeline: z.number().int().min(0).max(100),
    budget: z.number().int().min(0).max(100),
  })
  .strict();

const WarmthThresholdsSchema = z
  .object({
    hot: z.number().int().min(0).max(100),
    warm: z.number().int().min(0).max(100),
    cool: z.number().int().min(1).max(100),
  })
  .strict();

const QualificationThresholdsSchema = z
  .object({
    qualified: z.number().int().min(0).max(100),
    nurture: z.number().int().min(0).max(100),
  })
  .strict();

const UpdateConfigurationBody = z
  .object({
    expectedVersion: z.number().int().min(0).max(2_147_483_646),
    weights: ThresholdWeightsSchema,
    warmthThresholds: WarmthThresholdsSchema,
    qualificationThresholds: QualificationThresholdsSchema,
  })
  .strict();

const ListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict();

const AnalyticsQuery = z
  .object({
    windowDays: z.coerce.number().int().min(1).max(365).optional(),
  })
  .strict();

function parseEvaluationId(value: unknown): string {
  const parsed = EvaluationIdSchema.safeParse(typeof value === 'string' ? value : undefined);
  if (!parsed.success) {
    throw new AppError('evaluationId must be a UUID', {
      statusCode: 400,
      code: 'INVALID_EVALUATION_ID',
      details: { field: 'evaluationId' },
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

function serializeComponent(component: ScoreComponentView): Record<string, unknown> {
  return {
    weight: component.weight,
    rating: component.rating,
    points: component.points,
  };
}

function serializeAssessment(assessment: LeadAssessmentView): Record<string, unknown> {
  return {
    id: assessment.id,
    tenantId: assessment.tenantId,
    leadId: assessment.leadId,
    propertyType: assessment.propertyType,
    timeline: assessment.timeline,
    budgetCents: assessment.budgetCents,
    budgetBand: assessment.budgetBand,
    score: assessment.score,
    confidence: assessment.confidence,
    warmth: assessment.warmth,
    qualification: assessment.qualification,
    breakdown: {
      propertyType: serializeComponent(assessment.breakdown.propertyType),
      timeline: serializeComponent(assessment.breakdown.timeline),
      budget: serializeComponent(assessment.breakdown.budget),
    },
    rationale: assessment.rationale,
    rubricVersion: assessment.rubricVersion,
    configurationVersion: assessment.configurationVersion,
    idempotencyKey: assessment.idempotencyKey,
    evaluatedAt: assessment.evaluatedAt.toISOString(),
  };
}

function serializeConfiguration(configuration: ScoringConfigurationView): Record<string, unknown> {
  return {
    tenantId: configuration.tenantId,
    version: configuration.version,
    weights: configuration.weights,
    warmthThresholds: configuration.warmthThresholds,
    qualificationThresholds: configuration.qualificationThresholds,
    updatedAt: configuration.updatedAt?.toISOString() ?? null,
  };
}

function serializeBucket(bucket: AnalyticsBucketView): Record<string, unknown> {
  return {
    key: bucket.key,
    count: bucket.count,
    percentage: bucket.percentage,
    averageScore: bucket.averageScore,
  };
}

function serializeAnalytics(analytics: LeadAnalyticsSummary): Record<string, unknown> {
  return {
    tenantId: analytics.tenantId,
    windowDays: analytics.windowDays,
    generatedAt: analytics.generatedAt.toISOString(),
    totalEvaluations: analytics.totalEvaluations,
    scoredLeads: analytics.scoredLeads,
    averageScore: analytics.averageScore,
    warmth: analytics.warmth.map(serializeBucket),
    qualification: analytics.qualification.map(serializeBucket),
    propertyType: analytics.propertyType.map(serializeBucket),
    timeline: analytics.timeline.map(serializeBucket),
  };
}

/**
 * ai-engine HTTP adapter.
 *
 * Tenant ids come from the authenticated principal. Reads require `ai:read`;
 * recording an evaluation or replacing the scoring configuration additionally
 * requires `ai:manage`, which operators do not hold. Every route delegates to
 * the application service; no SQL or domain aggregate is reachable from here.
 */
export function createAiEngineRouter(
  service: LeadScoringService,
  guards: RequestAuthorizationGuards = permitAllGuards,
): Router {
  const router = Router();
  const read = guards.authorize(PERMISSIONS.aiRead);
  const manage = guards.authorize(PERMISSIONS.aiManage);

  router.get('/status', (_request, response) => {
    response.status(200).json({
      module: 'ai-engine',
      status: 'loaded',
    });
  });

  router.post('/tenants/:tenantId/evaluations', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = ScoreLeadBody.parse(request.body as unknown);
    const idempotencyKey = parseIdempotencyKey(request.header('idempotency-key'));

    const command: ScoreLeadCommand = {
      timeline: body.timeline,
      ...(body.leadId === undefined || body.leadId === null ? {} : { leadId: body.leadId }),
      ...(body.propertyType === undefined ? {} : { propertyType: body.propertyType }),
      ...(body.budgetCents === undefined ? {} : { budgetCents: body.budgetCents }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    };

    const result = await service.scoreLead(tenantId, command);
    response
      .status(result.idempotentReplay ? 200 : 201)
      .location(`${request.baseUrl}/tenants/${tenantId}/evaluations/${result.assessment.id}`)
      .json({
        evaluation: serializeAssessment(result.assessment),
        replayed: result.idempotentReplay,
      });
  });

  router.get('/tenants/:tenantId/evaluations', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = ListQuery.parse(request.query);
    const evaluations = await service.listEvaluations(tenantId, query.limit);

    response.status(200).json({ evaluations: evaluations.map(serializeAssessment) });
  });

  router.get('/tenants/:tenantId/evaluations/:evaluationId', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const evaluationId = parseEvaluationId(request.params.evaluationId);
    const evaluation = await service.getEvaluation(tenantId, evaluationId);

    response.status(200).json({ evaluation: serializeAssessment(evaluation) });
  });

  router.get('/tenants/:tenantId/analytics/leads', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const query = AnalyticsQuery.parse(request.query);
    const analytics = await service.getLeadAnalytics(tenantId, query.windowDays);

    response.status(200).json({ analytics: serializeAnalytics(analytics) });
  });

  router.get('/tenants/:tenantId/scoring-configuration', read, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const configuration = await service.getScoringConfiguration(tenantId);

    response.status(200).json({ configuration: serializeConfiguration(configuration) });
  });

  router.put('/tenants/:tenantId/scoring-configuration', manage, async (request, response) => {
    const tenantId = authenticatedTenantId(request);
    const body = UpdateConfigurationBody.parse(request.body as unknown);
    const configuration = await service.updateScoringConfiguration(tenantId, body);

    response.status(200).json({ configuration: serializeConfiguration(configuration) });
  });

  return router;
}
