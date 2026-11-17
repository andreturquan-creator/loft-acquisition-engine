import { AppError } from '../../../shared/index.js';
import type { LeadContact, LeadContactLookup } from '../../discovery/index.js';
import type { LeadStatus, LeadWarmth } from '../domain/lead-signals.js';
import type { LeadContactRecord, LeadDirectory } from '../application/ports/lead-directory.js';

function scopeViolation(): AppError {
  return new AppError('Discovery lead lookup escaped tenant scope', {
    statusCode: 500,
    code: 'OUTREACH_LEAD_SCOPE_VIOLATION',
  });
}

function corrupt(field: string): AppError {
  return new AppError(`Discovery lead contact has an invalid ${field}`, {
    statusCode: 500,
    code: 'OUTREACH_LEAD_CONTACT_CORRUPT',
    details: { field },
  });
}

function toStatus(value: string): LeadStatus {
  if (
    value !== 'new' &&
    value !== 'contact_attempted' &&
    value !== 'qualified' &&
    value !== 'unqualified' &&
    value !== 'converted' &&
    value !== 'archived'
  ) {
    throw corrupt('status');
  }
  return value;
}

function toWarmth(value: string): LeadWarmth {
  if (value !== 'hot' && value !== 'warm' && value !== 'cool' && value !== 'cold') {
    throw corrupt('warmth');
  }
  return value;
}

/**
 * Adapter between outreach's local lead port and discovery's public contact
 * façade.
 *
 * This is the only outreach file that imports the discovery module. The façade
 * is tenant-scoped and returns a narrow projection; the tenant check is repeated
 * here so a wiring mistake elsewhere cannot send one tenant's message to another
 * tenant's homeowner.
 */
export class DiscoveryLeadDirectory implements LeadDirectory {
  constructor(private readonly leadContacts: LeadContactLookup) {}

  async findLead(tenantId: string, leadId: string): Promise<LeadContactRecord | undefined> {
    const contact: LeadContact | undefined = await this.leadContacts.findLeadContact(
      tenantId,
      leadId,
    );
    if (contact === undefined) {
      return undefined;
    }
    if (contact.tenantId !== tenantId || contact.leadId !== leadId) {
      throw scopeViolation();
    }

    return {
      leadId: contact.leadId,
      tenantId: contact.tenantId,
      status: toStatus(contact.status),
      warmth: toWarmth(contact.warmth),
      fullName: contact.fullName,
      email: contact.email,
      phone: contact.phone,
      postcode: contact.postcode,
      propertyType: contact.propertyType,
      capturedAt: contact.capturedAt,
      outreachApproved: contact.outreachApproved,
    };
  }
}
