import { invalidScoringInput } from '../../domain/errors.js';
import type { LeadScoringRepository } from '../ports/lead-scoring-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toLeadAssessmentView, type LeadAssessmentView } from '../views.js';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

/**
 * Lists a tenant's most recent evaluations, newest first. The bounded limit
 * keeps the read cheap and prevents unbounded history scans.
 */
export class ListEvaluationsHandler {
  constructor(
    private readonly repository: LeadScoringRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(tenantId: string, limit?: number): Promise<readonly LeadAssessmentView[]> {
    await this.tenantGuard.requireTenant(tenantId);

    const resolvedLimit = this.resolveLimit(limit);
    const assessments = await this.repository.listEvaluations(tenantId, resolvedLimit);

    return assessments.map(toLeadAssessmentView);
  }

  private resolveLimit(limit: number | undefined): number {
    if (limit === undefined) {
      return DEFAULT_LIMIT;
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw invalidScoringInput('limit', `limit must be an integer between 1 and ${MAX_LIMIT}`);
    }
    return limit;
  }
}
