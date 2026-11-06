import { ScoringConfiguration } from '../../domain/scoring-configuration.js';
import type { LeadScoringRepository } from '../ports/lead-scoring-repository.js';
import type { TenantGuard } from '../tenant-guard.js';
import { toScoringConfigurationView, type ScoringConfigurationView } from '../views.js';

/**
 * Query handler for a tenant's effective scoring settings. A tenant that has
 * never saved settings receives version 0 defaults without a write, so reads
 * stay side-effect free.
 */
export class GetScoringConfigurationHandler {
  constructor(
    private readonly repository: LeadScoringRepository,
    private readonly tenantGuard: TenantGuard,
  ) {}

  async handle(tenantId: string): Promise<ScoringConfigurationView> {
    await this.tenantGuard.requireTenant(tenantId);

    const configuration =
      (await this.repository.findConfiguration(tenantId)) ??
      ScoringConfiguration.defaults(tenantId);

    return toScoringConfigurationView(configuration);
  }
}
