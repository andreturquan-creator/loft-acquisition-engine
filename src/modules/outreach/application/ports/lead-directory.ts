import type { Channel } from '../../domain/channel.js';
import type { LeadStatus, LeadWarmth } from '../../domain/lead-signals.js';

/**
 * The subset of a lead that outreach needs at send time.
 *
 * Contact details are PII, so they are resolved per dispatch through the
 * discovery module's public contact façade instead of being copied into a local
 * projection that would go stale when a homeowner changes their number.
 */
export interface LeadContactRecord {
  readonly leadId: string;
  readonly tenantId: string;
  readonly status: LeadStatus;
  readonly warmth: LeadWarmth;
  readonly fullName: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly postcode: string | null;
  readonly propertyType: string | null;
  readonly capturedAt: Date;
  /**
   * False until a tenant member clears an unverified public enquiry for
   * automated contact. Outreach must not message a lead while this is false.
   */
  readonly outreachApproved: boolean;
}

/**
 * Application-owned port. The single infrastructure adapter wraps discovery's
 * `LeadContactLookup` façade, so no other outreach file imports discovery.
 */
export interface LeadDirectory {
  findLead(tenantId: string, leadId: string): Promise<LeadContactRecord | undefined>;
}

/** The only address a channel can use; `undefined` when the lead has none. */
export function recipientForLead(channel: Channel, lead: LeadContactRecord): string | undefined {
  if (channel === 'email') {
    return lead.email ?? undefined;
  }
  return lead.phone ?? undefined;
}
