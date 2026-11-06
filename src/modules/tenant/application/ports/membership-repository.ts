import type { Role } from '../../../../shared/index.js';

export interface MembershipRow {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: Role;
  readonly userStatus: 'active' | 'invited' | 'disabled';
}

/**
 * Tenant-owned read port for authorization. It answers only "what role does
 * this user hold in this tenant?", which is the single fact the API gateway
 * needs to convert a signed identity into an authorized principal.
 */
export interface MembershipRepository {
  find(tenantId: string, userId: string): Promise<MembershipRow | undefined>;
}
