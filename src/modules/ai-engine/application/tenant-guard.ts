import type { TenantVerification, TenantVerificationService } from '../../tenant/index.js';
import { invalidTenantId, tenantNotEligible, tenantNotFound } from '../domain/errors.js';
import { isUuid } from '../domain/identifiers.js';

/**
 * Central tenant gate for every ai-engine use case.
 *
 * Reads require a known tenant; writes require an active one. The check is
 * answered exclusively through the tenant module's public verification contract,
 * so the ai-engine never reads tenant tables or trusts a tenant id from the
 * request body.
 */
export class TenantGuard {
  constructor(private readonly tenantVerification: TenantVerificationService) {}

  async requireTenant(tenantId: string): Promise<TenantVerification> {
    if (!isUuid(tenantId)) {
      throw invalidTenantId();
    }

    const verification = await this.tenantVerification.verify(tenantId);
    if (verification.status === 'unknown') {
      throw tenantNotFound();
    }

    return verification;
  }

  async requireActiveTenant(tenantId: string): Promise<TenantVerification> {
    const verification = await this.requireTenant(tenantId);
    if (verification.status !== 'verified') {
      throw tenantNotEligible(verification.status);
    }

    return verification;
  }
}
