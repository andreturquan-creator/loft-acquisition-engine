import { invalidScoringInput } from '../../domain/errors.js';
import type { LeadScoringRepository } from '../ports/lead-scoring-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toLeadAnalyticsSummary, type LeadAnalyticsSummary } from '../views.js';

const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 365;
const MILLISECONDS_PER_DAY = 86_400_000;

/**
 * Produces the tenant's lead-scoring analytics for a bounded time window.
 *
 * The repository performs grouped aggregates over `ai_engine.evaluations`; this
 * handler adds the time boundary and fills every vocabulary bucket with zero so
 * dashboards receive a stable shape.
 */
export class GetLeadAnalyticsHandler {
  constructor(
    private readonly repository: LeadScoringRepository,
    private readonly tenantGuard: TenantGuard,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async handle(tenantId: string, windowDays?: number): Promise<LeadAnalyticsSummary> {
    await this.tenantGuard.requireTenant(tenantId);

    const resolvedWindow = this.resolveWindow(windowDays);
    const generatedAt = this.now();
    const since = new Date(generatedAt.getTime() - resolvedWindow * MILLISECONDS_PER_DAY);

    const snapshot = await this.repository.summarize(tenantId, since);

    return toLeadAnalyticsSummary(snapshot, tenantId, resolvedWindow, generatedAt);
  }

  private resolveWindow(windowDays: number | undefined): number {
    if (windowDays === undefined) {
      return DEFAULT_WINDOW_DAYS;
    }
    if (!Number.isSafeInteger(windowDays) || windowDays < 1 || windowDays > MAX_WINDOW_DAYS) {
      throw invalidScoringInput(
        'windowDays',
        `windowDays must be an integer between 1 and ${MAX_WINDOW_DAYS}`,
      );
    }
    return windowDays;
  }
}
