import { evaluationNotFound, invalidScoringInput } from '../../domain/errors.js';
import { isUuid } from '../../domain/identifiers.js';
import type { LeadScoringRepository } from '../ports/lead-scoring-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toLeadAssessmentView, type LeadAssessmentView } from '../views.js';

/**
 * Reads one evaluation. The lookup is tenant-scoped, so knowing another tenant's
 * evaluation id is not enough to read it.
 */
export class GetEvaluationHandler {
  constructor(
    private readonly repository: LeadScoringRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(tenantId: string, evaluationId: string): Promise<LeadAssessmentView> {
    await this.tenantGuard.requireTenant(tenantId);

    if (!isUuid(evaluationId)) {
      throw invalidScoringInput('evaluationId', 'evaluationId must be a UUID');
    }

    const assessment = await this.repository.findEvaluation(tenantId, evaluationId);
    if (assessment === undefined) {
      throw evaluationNotFound();
    }

    return toLeadAssessmentView(assessment);
  }
}
