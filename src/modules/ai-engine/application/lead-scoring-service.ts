import type { ScoreLeadCommand, ScoreLeadHandler } from './commands/score-lead.handler.js';
import type {
  UpdateScoringConfigurationCommand,
  UpdateScoringConfigurationHandler,
} from './commands/update-scoring-configuration.handler.js';
import type { GetEvaluationHandler } from './queries/get-evaluation.handler.js';
import type { GetLeadAnalyticsHandler } from './queries/get-lead-analytics.handler.js';
import type { GetScoringConfigurationHandler } from './queries/get-scoring-configuration.handler.js';
import type { ListEvaluationsHandler } from './queries/list-evaluations.handler.js';
import type {
  LeadAnalyticsSummary,
  LeadAssessmentView,
  ScoreLeadResult,
  ScoringConfigurationView,
} from './views.js';

/**
 * Use-case surface consumed by the HTTP adapter.
 *
 * The service is deliberately narrow: commands and queries are separate
 * handlers, and the router cannot reach the repository, the domain aggregate or
 * discovery directly.
 */
export interface LeadScoringService {
  scoreLead(tenantId: string, command: ScoreLeadCommand): Promise<ScoreLeadResult>;
  listEvaluations(tenantId: string, limit?: number): Promise<readonly LeadAssessmentView[]>;
  getEvaluation(tenantId: string, evaluationId: string): Promise<LeadAssessmentView>;
  getLeadAnalytics(tenantId: string, windowDays?: number): Promise<LeadAnalyticsSummary>;
  getScoringConfiguration(tenantId: string): Promise<ScoringConfigurationView>;
  updateScoringConfiguration(
    tenantId: string,
    command: UpdateScoringConfigurationCommand,
  ): Promise<ScoringConfigurationView>;
}

export class DefaultLeadScoringService implements LeadScoringService {
  constructor(
    private readonly scoreLeadHandler: ScoreLeadHandler,
    private readonly getEvaluationHandler: GetEvaluationHandler,
    private readonly listEvaluationsHandler: ListEvaluationsHandler,
    private readonly getLeadAnalyticsHandler: GetLeadAnalyticsHandler,
    private readonly getScoringConfigurationHandler: GetScoringConfigurationHandler,
    private readonly updateScoringConfigurationHandler: UpdateScoringConfigurationHandler,
  ) {}

  scoreLead(tenantId: string, command: ScoreLeadCommand): Promise<ScoreLeadResult> {
    return this.scoreLeadHandler.handle(tenantId, command);
  }

  listEvaluations(tenantId: string, limit?: number): Promise<readonly LeadAssessmentView[]> {
    return this.listEvaluationsHandler.handle(tenantId, limit);
  }

  getEvaluation(tenantId: string, evaluationId: string): Promise<LeadAssessmentView> {
    return this.getEvaluationHandler.handle(tenantId, evaluationId);
  }

  getLeadAnalytics(tenantId: string, windowDays?: number): Promise<LeadAnalyticsSummary> {
    return this.getLeadAnalyticsHandler.handle(tenantId, windowDays);
  }

  getScoringConfiguration(tenantId: string): Promise<ScoringConfigurationView> {
    return this.getScoringConfigurationHandler.handle(tenantId);
  }

  updateScoringConfiguration(
    tenantId: string,
    command: UpdateScoringConfigurationCommand,
  ): Promise<ScoringConfigurationView> {
    return this.updateScoringConfigurationHandler.handle(tenantId, command);
  }
}
