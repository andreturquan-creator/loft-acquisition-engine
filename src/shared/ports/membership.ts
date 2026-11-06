import type { Role } from '../auth/principal.js';

/**
 * Persisted tenant membership used by the gateway to turn a signed identity
 * into an authorized principal.
 *
 * The role is re-read from the database rather than trusted from the token so a
 * demotion takes effect without waiting for the token to expire. Tokens still
 * have to be valid; membership only narrows what they grant.
 */
export interface TenantMembershipRecord {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: Role;
  readonly userStatus: 'active' | 'invited' | 'disabled';
}

export interface MembershipVerifier {
  verify(tenantId: string, userId: string): Promise<TenantMembershipRecord | undefined>;
}
