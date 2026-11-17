import express, { type Express } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createErrorHandler } from '../../src/infrastructure/http/error-handler.js';
import { withTestPrincipal } from '../helpers/test-principal.js';
import { createAiEngineModule } from '../../src/modules/ai-engine/index.js';
import { AI_ENGINE_EVENT_TYPES } from '../../src/modules/ai-engine/application/ai-engine-events.js';
import { ScoreLeadHandler } from '../../src/modules/ai-engine/application/commands/score-lead.handler.js';
import { UpdateScoringConfigurationHandler } from '../../src/modules/ai-engine/application/commands/update-scoring-configuration.handler.js';
import {
  DefaultLeadScoringService,
  type LeadScoringService,
} from '../../src/modules/ai-engine/application/lead-scoring-service.js';
import type {
  LeadDirectory,
  LeadDirectoryEntry,
} from '../../src/modules/ai-engine/application/ports/lead-directory.js';
import type {
  AnalyticsCount,
  EvaluationSaveOutcome,
  LeadAnalyticsSnapshot,
  LeadScoringRepository,
  OutboxEventRecord,
} from '../../src/modules/ai-engine/application/ports/lead-scoring-repository.js';
import { GetEvaluationHandler } from '../../src/modules/ai-engine/application/queries/get-evaluation.handler.js';
import { GetLeadAnalyticsHandler } from '../../src/modules/ai-engine/application/queries/get-lead-analytics.handler.js';
import { GetScoringConfigurationHandler } from '../../src/modules/ai-engine/application/queries/get-scoring-configuration.handler.js';
import { ListEvaluationsHandler } from '../../src/modules/ai-engine/application/queries/list-evaluations.handler.js';
import { TenantGuard } from '../../src/modules/ai-engine/application/tenant-guard.js';
import {
  LeadAssessment,
  type LeadAssessmentSnapshot,
} from '../../src/modules/ai-engine/domain/lead-assessment.js';
import {
  ScoringConfiguration,
  type CreateScoringConfigurationInput,
} from '../../src/modules/ai-engine/domain/scoring-configuration.js';
import {
  DEFAULT_SCORING_RULES,
  normalizePropertyType,
  type ScoringRules,
} from '../../src/modules/ai-engine/domain/scoring.js';
import { createAiEngineRouter } from '../../src/modules/ai-engine/interface/http/ai-engine.routes.js';
import type {
  TenantVerification,
  TenantVerificationService,
} from '../../src/modules/tenant/index.js';
import type { Database, Logger, ModuleContext } from '../../src/shared/index.js';

const TENANT_ID = '3f2f6f6e-8d1a-4f7b-9c2e-5a6b7c8d9e0f';
const OTHER_TENANT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const LEAD_ID = '11111111-1111-4111-8111-111111111111';
const EVALUATION_ID = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-02-01T12:00:00.000Z');
const HASH = 'a'.repeat(64);

function createLogger(): Logger {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
}

type VerificationStatus = 'verified' | 'inactive' | 'unknown';

function createTenantVerification(status: VerificationStatus): TenantVerificationService {
  return {
    verify(tenantId: string): Promise<TenantVerification> {
      const checkedAt = NOW;
      switch (status) {
        case 'verified':
          return Promise.resolve({
            tenantId,
            status,
            tenantStatus: 'active',
            checkedAt,
          });
        case 'inactive':
          return Promise.resolve({
            tenantId,
            status,
            tenantStatus: 'suspended',
            checkedAt,
          });
        case 'unknown':
          return Promise.resolve({ tenantId, status, checkedAt });
      }
    },
  };
}

class InMemoryLeadDirectory implements LeadDirectory {
  private readonly leads = new Map<string, LeadDirectoryEntry>();

  seed(entry: LeadDirectoryEntry): void {
    this.leads.set(entry.leadId, entry);
  }

  findLead(tenantId: string, leadId: string): Promise<LeadDirectoryEntry | undefined> {
    const lead = this.leads.get(leadId);
    return Promise.resolve(lead?.tenantId === tenantId ? lead : undefined);
  }
}

function groupCounts(
  assessments: readonly LeadAssessment[],
  keyOf: (assessment: LeadAssessment) => string,
): readonly AnalyticsCount[] {
  const groups = new Map<string, { count: number; sum: number }>();

  for (const assessment of assessments) {
    const key = keyOf(assessment);
    const current = groups.get(key) ?? { count: 0, sum: 0 };
    current.count += 1;
    current.sum += assessment.score;
    groups.set(key, current);
  }

  return [...groups.entries()].map(([key, group]) => ({
    key,
    count: group.count,
    averageScore: group.sum / group.count,
  }));
}

class InMemoryLeadScoringRepository implements LeadScoringRepository {
  readonly configurations = new Map<string, ScoringConfiguration>();
  readonly assessments = new Map<string, LeadAssessment>();
  readonly outbox: OutboxEventRecord[] = [];
  private readonly idempotency = new Map<string, LeadAssessment>();

  findConfiguration(tenantId: string): Promise<ScoringConfiguration | undefined> {
    return Promise.resolve(this.configurations.get(tenantId));
  }

  saveConfiguration(
    configuration: ScoringConfiguration,
    expectedVersion: number,
    outbox: OutboxEventRecord,
  ): Promise<ScoringConfiguration | undefined> {
    const current = this.configurations.get(configuration.tenantId)?.version ?? 0;
    if (current !== expectedVersion) {
      return Promise.resolve(undefined);
    }

    this.configurations.set(configuration.tenantId, configuration);
    this.outbox.push(outbox);
    return Promise.resolve(configuration);
  }

  findEvaluation(tenantId: string, evaluationId: string): Promise<LeadAssessment | undefined> {
    const assessment = this.assessments.get(evaluationId);
    return Promise.resolve(assessment?.tenantId === tenantId ? assessment : undefined);
  }

  findEvaluationByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<LeadAssessment | undefined> {
    return Promise.resolve(this.idempotency.get(`${tenantId}:${idempotencyKey}`));
  }

  saveEvaluation(
    assessment: LeadAssessment,
    outbox: OutboxEventRecord,
  ): Promise<EvaluationSaveOutcome> {
    const key = assessment.idempotencyKey;
    if (key !== null) {
      const existing = this.idempotency.get(`${assessment.tenantId}:${key}`);
      if (existing !== undefined) {
        return Promise.resolve({ status: 'duplicate', assessment: existing });
      }
    }

    this.assessments.set(assessment.id, assessment);
    if (key !== null) {
      this.idempotency.set(`${assessment.tenantId}:${key}`, assessment);
    }
    this.outbox.push(outbox);

    return Promise.resolve({ status: 'created', assessment });
  }

  listEvaluations(tenantId: string, limit: number): Promise<readonly LeadAssessment[]> {
    return Promise.resolve(
      [...this.assessments.values()]
        .filter((assessment) => assessment.tenantId === tenantId)
        .sort((left, right) => right.evaluatedAt.getTime() - left.evaluatedAt.getTime())
        .slice(0, limit),
    );
  }

  summarize(tenantId: string, since: Date): Promise<LeadAnalyticsSnapshot> {
    const scoped = [...this.assessments.values()].filter(
      (assessment) =>
        assessment.tenantId === tenantId && assessment.evaluatedAt.getTime() >= since.getTime(),
    );
    const total = scoped.length;
    const averageScore =
      total === 0 ? 0 : scoped.reduce((sum, assessment) => sum + assessment.score, 0) / total;
    const scoredLeads = new Set(
      scoped
        .map((assessment) => assessment.leadId)
        .filter((leadId): leadId is string => leadId !== null),
    ).size;

    return Promise.resolve({
      totalEvaluations: total,
      scoredLeads,
      averageScore,
      warmth: groupCounts(scoped, (assessment) => assessment.warmth),
      qualification: groupCounts(scoped, (assessment) => assessment.qualification),
      propertyType: groupCounts(scoped, (assessment) => assessment.propertyType),
      timeline: groupCounts(scoped, (assessment) => assessment.timeline),
    });
  }
}

interface Harness {
  readonly service: DefaultLeadScoringService;
  readonly repository: InMemoryLeadScoringRepository;
  readonly directory: InMemoryLeadDirectory;
}

function buildHarness(status: VerificationStatus = 'verified'): Harness {
  const repository = new InMemoryLeadScoringRepository();
  const directory = new InMemoryLeadDirectory();
  const guard = new TenantGuard(createTenantVerification(status));
  const logger = createLogger();
  const now = (): Date => NOW;

  const service = new DefaultLeadScoringService(
    new ScoreLeadHandler(repository, directory, guard, logger, now),
    new GetEvaluationHandler(repository, guard),
    new ListEvaluationsHandler(repository, guard),
    new GetLeadAnalyticsHandler(repository, guard, now),
    new GetScoringConfigurationHandler(repository, guard),
    new UpdateScoringConfigurationHandler(repository, guard, logger, now),
  );

  return { service, repository, directory };
}

function seedLead(
  directory: InMemoryLeadDirectory,
  overrides: Partial<LeadDirectoryEntry> = {},
): void {
  directory.seed({
    leadId: LEAD_ID,
    tenantId: TENANT_ID,
    status: 'new',
    propertyType: 'detached',
    capturedAt: NOW,
    ...overrides,
  });
}

function createTestApp(service: LeadScoringService): Express {
  const app = express();
  app.use(express.json());
  app.use(withTestPrincipal(TENANT_ID));
  app.use('/ai-engine', createAiEngineRouter(service));
  app.use(createErrorHandler(createLogger()));
  return app;
}

function customRules(overrides: {
  weights?: ScoringRules['weights'];
  warmthThresholds?: ScoringRules['warmthThresholds'];
  qualificationThresholds?: ScoringRules['qualificationThresholds'];
}): ScoringRules {
  return {
    weights: overrides.weights ?? DEFAULT_SCORING_RULES.weights,
    warmthThresholds: overrides.warmthThresholds ?? DEFAULT_SCORING_RULES.warmthThresholds,
    qualificationThresholds:
      overrides.qualificationThresholds ?? DEFAULT_SCORING_RULES.qualificationThresholds,
  };
}

function configurationInput(
  overrides: Partial<CreateScoringConfigurationInput> = {},
): CreateScoringConfigurationInput {
  return {
    tenantId: TENANT_ID,
    version: 1,
    rules: DEFAULT_SCORING_RULES,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('lead warmth rubric', () => {
  it('scores an ideal detached, immediate, well-funded lead at 100', () => {
    const configuration = ScoringConfiguration.defaults(TENANT_ID);
    const assessment = LeadAssessment.evaluate({
      id: EVALUATION_ID,
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      propertyType: 'detached',
      timeline: 'immediate',
      budgetCents: 6_000_000,
      rules: configuration.rules,
      configurationVersion: 0,
      requestHash: HASH,
      now: NOW,
    });

    expect(assessment.score).toBe(100);
    expect(assessment.confidence).toBe(100);
    expect(assessment.warmth).toBe('hot');
    expect(assessment.qualification).toBe('qualified');
    expect(assessment.budgetBand).toBe('60k_plus');
    expect(assessment.breakdown.propertyType).toEqual({
      weight: 40,
      rating: 1,
      points: 40,
    });
    expect(assessment.rationale).toContain('detached');
    expect(assessment.rationale).toContain('100 of 100');
  });

  it('penalises an unsuitable property, distant timeline and low budget', () => {
    const configuration = ScoringConfiguration.defaults(TENANT_ID);
    const assessment = LeadAssessment.evaluate({
      id: EVALUATION_ID,
      tenantId: TENANT_ID,
      propertyType: 'flat',
      timeline: 'beyond_12_months',
      budgetCents: 1_500_000,
      rules: configuration.rules,
      configurationVersion: 0,
      requestHash: HASH,
      now: NOW,
    });

    expect(assessment.score).toBe(17);
    expect(assessment.warmth).toBe('cold');
    expect(assessment.qualification).toBe('disqualified');
    expect(assessment.budgetBand).toBe('under_20k');
  });

  it('reports lower confidence when timeline and budget are unknown', () => {
    const configuration = ScoringConfiguration.defaults(TENANT_ID);
    const assessment = LeadAssessment.evaluate({
      id: EVALUATION_ID,
      tenantId: TENANT_ID,
      propertyType: 'detached',
      timeline: 'unknown',
      budgetCents: null,
      rules: configuration.rules,
      configurationVersion: 0,
      requestHash: HASH,
      now: NOW,
    });

    expect(assessment.score).toBe(40);
    expect(assessment.confidence).toBe(40);
    expect(assessment.warmth).toBe('cool');
    expect(assessment.qualification).toBe('nurture');
  });

  it('honours tenant-specific weights', () => {
    const rules = customRules({
      weights: { propertyType: 0, timeline: 0, budget: 100 },
    });
    const configuration = ScoringConfiguration.create(configurationInput({ rules }));
    const assessment = LeadAssessment.evaluate({
      id: EVALUATION_ID,
      tenantId: TENANT_ID,
      propertyType: 'flat',
      timeline: 'unknown',
      budgetCents: 6_000_000,
      rules: configuration.rules,
      configurationVersion: configuration.version,
      requestHash: HASH,
      now: NOW,
    });

    expect(assessment.score).toBe(100);
    expect(assessment.confidence).toBe(100);
  });

  it('normalises property type aliases from lead forms', () => {
    expect(normalizePropertyType('Semi-detached')).toBe('semi_detached');
    expect(normalizePropertyType('mid terrace')).toBe('terraced');
    expect(normalizePropertyType('apartment')).toBe('flat');
    expect(normalizePropertyType('castle')).toBeUndefined();
  });

  it('rejects a rule set whose weights do not sum to 100', () => {
    expect(() =>
      ScoringConfiguration.create(
        configurationInput({
          rules: customRules({ weights: { propertyType: 40, timeline: 30, budget: 20 } }),
        }),
      ),
    ).toThrowError(/sum to 100/);
  });

  it('rejects warmth thresholds that are out of order', () => {
    expect(() =>
      ScoringConfiguration.create(
        configurationInput({
          rules: customRules({
            warmthThresholds: { hot: 50, warm: 70, cool: 40 },
          }),
        }),
      ),
    ).toThrowError(/hot >= warm >= cool/);
  });

  it('rejects a stored assessment whose score is outside the rubric range', () => {
    const assessment = LeadAssessment.evaluate({
      id: EVALUATION_ID,
      tenantId: TENANT_ID,
      propertyType: 'detached',
      timeline: 'immediate',
      budgetCents: 6_000_000,
      rules: DEFAULT_SCORING_RULES,
      configurationVersion: 1,
      requestHash: HASH,
      now: NOW,
    });
    const snapshot: LeadAssessmentSnapshot = assessment.toSnapshot();

    expect(() => LeadAssessment.reconstitute({ ...snapshot, score: 101 })).toThrowError(
      /invalid score/,
    );
    expect(() =>
      LeadAssessment.reconstitute({
        ...snapshot,
        budgetBand: '60k_plus',
        budgetCents: 1_000_000,
      }),
    ).toThrowError(/invalid budget_band/);
  });
});

describe('ai-engine application service', () => {
  it('rejects unknown and inactive tenants before scoring', async () => {
    const unknown = buildHarness('unknown');
    await expect(
      unknown.service.scoreLead(TENANT_ID, {
        propertyType: 'detached',
        timeline: 'immediate',
      }),
    ).rejects.toMatchObject({ code: 'TENANT_NOT_FOUND' });
    expect(unknown.repository.outbox).toEqual([]);

    const inactive = buildHarness('inactive');
    await expect(
      inactive.service.scoreLead(TENANT_ID, {
        propertyType: 'detached',
        timeline: 'immediate',
      }),
    ).rejects.toMatchObject({ code: 'TENANT_NOT_ELIGIBLE' });
    expect(inactive.repository.outbox).toEqual([]);
  });

  it('scores a discovery lead using its stored property type', async () => {
    const { service, repository, directory } = buildHarness();
    seedLead(directory, { propertyType: 'semi-detached' });

    const result = await service.scoreLead(TENANT_ID, {
      leadId: LEAD_ID,
      timeline: 'within_3_months',
      budgetCents: 4_500_000,
    });

    expect(result.idempotentReplay).toBe(false);
    expect(result.assessment.leadId).toBe(LEAD_ID);
    expect(result.assessment.propertyType).toBe('semi_detached');
    expect(result.assessment.score).toBe(87);
    expect(result.assessment.warmth).toBe('hot');
    expect(repository.outbox).toHaveLength(1);
    expect(repository.outbox[0]).toMatchObject({
      tenantId: TENANT_ID,
      eventType: AI_ENGINE_EVENT_TYPES.leadScored,
      payload: {
        evaluationId: result.assessment.id,
        leadId: LEAD_ID,
        score: 87,
      },
    });
    expect(repository.outbox[0]?.payload).not.toHaveProperty('email');
    expect(repository.outbox[0]?.payload).not.toHaveProperty('phone');
  });

  it('rejects a missing or archived discovery lead', async () => {
    const missing = buildHarness();
    await expect(
      missing.service.scoreLead(TENANT_ID, {
        leadId: LEAD_ID,
        timeline: 'immediate',
      }),
    ).rejects.toMatchObject({ code: 'LEAD_NOT_FOUND' });

    const archived = buildHarness();
    seedLead(archived.directory, { status: 'archived' });
    await expect(
      archived.service.scoreLead(TENANT_ID, {
        leadId: LEAD_ID,
        timeline: 'immediate',
      }),
    ).rejects.toMatchObject({ code: 'LEAD_ARCHIVED' });
  });

  it('requires a property type when no lead supplies one', async () => {
    const { service } = buildHarness();

    await expect(service.scoreLead(TENANT_ID, { timeline: 'immediate' })).rejects.toMatchObject({
      code: 'INVALID_SCORING_INPUT',
    });
  });

  it('replays an idempotent request and rejects a changed payload', async () => {
    const { service, repository } = buildHarness();
    const command = {
      propertyType: 'detached',
      timeline: 'immediate',
      budgetCents: 6_000_000,
      idempotencyKey: 'score-request-1',
    } as const;

    const first = await service.scoreLead(TENANT_ID, command);
    const replay = await service.scoreLead(TENANT_ID, command);

    expect(first.idempotentReplay).toBe(false);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.assessment.id).toBe(first.assessment.id);
    expect(repository.outbox).toHaveLength(1);

    await expect(
      service.scoreLead(TENANT_ID, {
        ...command,
        budgetCents: 2_000_000,
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('replays an accepted score even after the lead is archived', async () => {
    const { service, directory } = buildHarness();
    seedLead(directory);
    const command = {
      leadId: LEAD_ID,
      timeline: 'immediate',
      budgetCents: 6_000_000,
      idempotencyKey: 'score-before-archive',
    } as const;

    const first = await service.scoreLead(TENANT_ID, command);
    seedLead(directory, { status: 'archived' });
    const replay = await service.scoreLead(TENANT_ID, command);

    expect(replay.idempotentReplay).toBe(true);
    expect(replay.assessment.id).toBe(first.assessment.id);
  });

  it('returns defaults and applies an optimistic configuration update', async () => {
    const { service, repository } = buildHarness();

    const defaults = await service.getScoringConfiguration(TENANT_ID);
    expect(defaults.version).toBe(0);
    expect(defaults.updatedAt).toBeNull();
    expect(defaults.weights).toEqual({ propertyType: 40, timeline: 30, budget: 30 });

    const updated = await service.updateScoringConfiguration(TENANT_ID, {
      expectedVersion: 0,
      weights: { propertyType: 50, timeline: 25, budget: 25 },
      warmthThresholds: { hot: 75, warm: 55, cool: 35 },
      qualificationThresholds: { qualified: 65, nurture: 35 },
    });

    expect(updated.version).toBe(1);
    expect(updated.weights.propertyType).toBe(50);
    expect(repository.outbox.at(-1)).toMatchObject({
      eventType: AI_ENGINE_EVENT_TYPES.scoringConfigurationUpdated,
      payload: { version: 1, tenantId: TENANT_ID },
    });

    const updatedAgain = await service.updateScoringConfiguration(TENANT_ID, {
      expectedVersion: 1,
      weights: { propertyType: 45, timeline: 35, budget: 20 },
      warmthThresholds: { hot: 78, warm: 58, cool: 38 },
      qualificationThresholds: { qualified: 68, nurture: 38 },
    });

    expect(updatedAgain.version).toBe(2);
    expect(updatedAgain.weights).toEqual({ propertyType: 45, timeline: 35, budget: 20 });
    expect(repository.outbox.at(-1)).toMatchObject({
      eventType: AI_ENGINE_EVENT_TYPES.scoringConfigurationUpdated,
      payload: { version: 2, tenantId: TENANT_ID },
    });

    await expect(
      service.updateScoringConfiguration(TENANT_ID, {
        expectedVersion: 0,
        weights: { propertyType: 40, timeline: 30, budget: 30 },
        warmthThresholds: { hot: 80, warm: 60, cool: 40 },
        qualificationThresholds: { qualified: 70, nurture: 40 },
      }),
    ).rejects.toMatchObject({ code: 'SCORING_CONFIGURATION_CONFLICT' });
  });

  it('returns evaluation detail, bounded history and stable analytics buckets', async () => {
    const { service } = buildHarness();

    const first = await service.scoreLead(TENANT_ID, {
      propertyType: 'detached',
      timeline: 'immediate',
      budgetCents: 6_000_000,
    });
    await service.scoreLead(TENANT_ID, {
      propertyType: 'flat',
      timeline: 'beyond_12_months',
      budgetCents: 1_000_000,
    });

    const detail = await service.getEvaluation(TENANT_ID, first.assessment.id);
    expect(detail.id).toBe(first.assessment.id);

    const history = await service.listEvaluations(TENANT_ID, 10);
    expect(history).toHaveLength(2);

    const analytics = await service.getLeadAnalytics(TENANT_ID, 30);
    expect(analytics.totalEvaluations).toBe(2);
    expect(analytics.averageScore).toBe(58.5);
    expect(analytics.warmth).toHaveLength(4);
    expect(analytics.qualification).toHaveLength(3);
    expect(analytics.propertyType).toHaveLength(6);
    expect(analytics.timeline).toHaveLength(6);
    expect(analytics.warmth.find((bucket) => bucket.key === 'hot')).toMatchObject({
      count: 1,
      percentage: 50,
    });
    expect(analytics.propertyType.find((bucket) => bucket.key === 'bungalow')).toMatchObject({
      count: 0,
      percentage: 0,
    });

    await expect(service.getEvaluation(TENANT_ID, EVALUATION_ID)).rejects.toMatchObject({
      code: 'EVALUATION_NOT_FOUND',
    });
    await expect(service.getLeadAnalytics(TENANT_ID, 0)).rejects.toMatchObject({
      code: 'INVALID_SCORING_INPUT',
    });
  });

  it('does not expose another tenant evaluation through a scoped read', async () => {
    const { service } = buildHarness();
    const scored = await service.scoreLead(TENANT_ID, {
      propertyType: 'detached',
      timeline: 'immediate',
      budgetCents: 6_000_000,
    });

    await expect(
      service.getEvaluation(OTHER_TENANT_ID, scored.assessment.id),
    ).rejects.toMatchObject({ code: 'EVALUATION_NOT_FOUND' });
  });
});

describe('ai-engine HTTP adapter', () => {
  it('serves the module-loaded probe', async () => {
    const response = await request(createTestApp(buildHarness().service)).get('/ai-engine/status');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ module: 'ai-engine', status: 'loaded' });
  });

  it('rejects malformed tenant ids and bodies at the edge', async () => {
    const app = createTestApp(buildHarness().service);

    const tenant = await request(app).post('/ai-engine/tenants/not-a-uuid/evaluations');
    expect(tenant.status).toBe(400);
    expect(tenant.body).toMatchObject({ code: 'INVALID_TENANT_ID' });

    const body = await request(app)
      .post(`/ai-engine/tenants/${TENANT_ID}/evaluations`)
      .send({ propertyType: 'detached' });
    expect(body.status).toBe(400);
    expect(body.body).toMatchObject({ code: 'VALIDATION_FAILED' });

    const idempotency = await request(app)
      .post(`/ai-engine/tenants/${TENANT_ID}/evaluations`)
      .set('idempotency-key', 'not valid!')
      .send({ propertyType: 'detached', timeline: 'immediate' });
    expect(idempotency.status).toBe(400);
    expect(idempotency.body).toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
  });

  it('scores a lead, replays the idempotent retry and reads it back', async () => {
    const app = createTestApp(buildHarness().service);
    const payload = {
      leadId: LEAD_ID,
      timeline: 'immediate',
      budgetCents: 6_000_000,
    };

    const created = await request(app)
      .post(`/ai-engine/tenants/${TENANT_ID}/evaluations`)
      .set('idempotency-key', 'http-score-1')
      .send(payload);

    expect(created.status).toBe(404);
    expect(created.body).toMatchObject({ code: 'LEAD_NOT_FOUND' });

    const { service, directory } = buildHarness();
    seedLead(directory);
    const seededApp = createTestApp(service);

    const scored = await request(seededApp)
      .post(`/ai-engine/tenants/${TENANT_ID}/evaluations`)
      .set('idempotency-key', 'http-score-1')
      .send(payload);

    expect(scored.status).toBe(201);
    expect(scored.body.evaluation).toMatchObject({
      tenantId: TENANT_ID,
      leadId: LEAD_ID,
      propertyType: 'detached',
      score: 100,
      warmth: 'hot',
      qualification: 'qualified',
    });
    expect(scored.headers.location).toContain(
      `/ai-engine/tenants/${TENANT_ID}/evaluations/${scored.body.evaluation.id}`,
    );

    const replay = await request(seededApp)
      .post(`/ai-engine/tenants/${TENANT_ID}/evaluations`)
      .set('idempotency-key', 'http-score-1')
      .send(payload);

    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.evaluation.id).toBe(scored.body.evaluation.id);

    const detail = await request(seededApp).get(
      `/ai-engine/tenants/${TENANT_ID}/evaluations/${scored.body.evaluation.id}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.evaluation.id).toBe(scored.body.evaluation.id);
  });

  it('exposes analytics and validates the window', async () => {
    const { service } = buildHarness();
    await service.scoreLead(TENANT_ID, {
      propertyType: 'detached',
      timeline: 'immediate',
      budgetCents: 6_000_000,
    });
    const app = createTestApp(service);

    const analytics = await request(app).get(
      `/ai-engine/tenants/${TENANT_ID}/analytics/leads?windowDays=30`,
    );
    expect(analytics.status).toBe(200);
    expect(analytics.body.analytics).toMatchObject({
      tenantId: TENANT_ID,
      windowDays: 30,
      totalEvaluations: 1,
      averageScore: 100,
    });
    expect(analytics.body.analytics.warmth).toHaveLength(4);

    const invalid = await request(app).get(
      `/ai-engine/tenants/${TENANT_ID}/analytics/leads?windowDays=0`,
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('reads defaults, updates configuration and rejects a stale version', async () => {
    const app = createTestApp(buildHarness().service);
    const base = `/ai-engine/tenants/${TENANT_ID}/scoring-configuration`;

    const defaults = await request(app).get(base);
    expect(defaults.status).toBe(200);
    expect(defaults.body.configuration).toMatchObject({ version: 0, updatedAt: null });

    const body = {
      expectedVersion: 0,
      weights: { propertyType: 50, timeline: 25, budget: 25 },
      warmthThresholds: { hot: 75, warm: 55, cool: 35 },
      qualificationThresholds: { qualified: 65, nurture: 35 },
    };

    const updated = await request(app).put(base).send(body);
    expect(updated.status).toBe(200);
    expect(updated.body.configuration).toMatchObject({ version: 1 });

    const stale = await request(app).put(base).send(body);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'SCORING_CONFIGURATION_CONFLICT' });
  });
});

describe('ai-engine module contract', () => {
  function createContext(): {
    readonly context: ModuleContext;
    readonly queryMock: ReturnType<typeof vi.fn>;
  } {
    const queryMock = vi.fn();
    const database: Database = {
      query: queryMock,
      transaction: vi.fn(),
      ping: vi.fn(() => Promise.resolve()),
      close: vi.fn(() => Promise.resolve()),
    };

    return {
      context: {
        logger: createLogger(),
        database,
        eventBus: {
          publish: vi.fn(() => Promise.resolve()),
          subscribe: vi.fn(() => () => undefined),
        },
      },
      queryMock,
    };
  }

  it('constructs without I/O and follows the AppModule lifecycle', async () => {
    const { context, queryMock } = createContext();
    const module = createAiEngineModule(context, {
      tenantVerification: createTenantVerification('verified'),
      leadLookup: new InMemoryLeadDirectory(),
    });

    expect(module.name).toBe('ai-engine');
    expect(module.mountPath).toBe('/ai-engine');
    expect(module.health()).toEqual({
      status: 'degraded',
      details: { reason: 'not-started' },
    });
    expect(queryMock.mock.calls).toHaveLength(0);

    expect(module.register()).toBe(module.router);
    module.start();
    expect(module.health()).toMatchObject({
      status: 'up',
      details: {
        schema: 'ai_engine',
        scoringEngine: 'deterministic-rubric',
        rubricVersion: 'rubric-v1',
      },
    });

    await module.stop();
    expect(module.health()).toEqual({
      status: 'degraded',
      details: { reason: 'not-started' },
    });
  });

  it('mounts the scoring surface under the module path', async () => {
    const module = createAiEngineModule(createContext().context, {
      tenantVerification: createTenantVerification('verified'),
      leadLookup: new InMemoryLeadDirectory(),
    });
    module.start();

    const app = express();
    app.use(module.mountPath, module.router);
    app.use(createErrorHandler(createLogger()));

    const response = await request(app).get('/ai-engine/status');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ module: 'ai-engine', status: 'loaded' });
  });
});
