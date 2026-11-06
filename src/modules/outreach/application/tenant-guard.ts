import type { TenantVerification, TenantVerificationService } from '../../tenant/index.js';
import { invalidTenantId, tenantNotEligible, tenantNotFound } from '../domain/errors.js';
import { isUuid } from '../domain/identifiers.js';

/**
 * Central tenant gate for every outreach use case.
 *
 * Reads require a known tenant; sends require an active one. The answer comes
 * exclusively from the tenant module's public verification contract, so
 * outreach never reads tenant tables and never trusts a tenant id from a body.
 */
export class TenantGuard {
  constructor(private readonly tenantVerification: TenantVerificationService) {}

  /** Non-throwing lookup for event consumers, which skip rather than fail. */
  async verify(tenantId: string): Promise<TenantVerification> {
    if (!isUuid(tenantId)) {
      throw invalidTenantId();
    }
    return this.tenantVerification.verify(tenantId);
  }

  async requireTenant(tenantId: string): Promise<TenantVerification> {
    const verification = await this.verify(tenantId);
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
