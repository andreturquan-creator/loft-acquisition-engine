import type { LeadLookup } from '../../discovery/index.js';
import { AppError } from '../../../shared/index.js';
import {
  LEAD_DIRECTORY_STATUSES,
  type LeadDirectory,
  type LeadDirectoryEntry,
  type LeadDirectoryStatus,
} from '../application/ports/lead-directory.js';

function leadDirectoryDataCorrupt(field: string): AppError {
  return new AppError(`Discovery lead projection has an invalid ${field}`, {
    statusCode: 500,
    code: 'LEAD_DIRECTORY_DATA_CORRUPT',
    details: { field },
  });
}

function toStatus(value: string): LeadDirectoryStatus {
  if (!(LEAD_DIRECTORY_STATUSES as readonly string[]).includes(value)) {
    throw leadDirectoryDataCorrupt('status');
  }
  return value as LeadDirectoryStatus;
}

/**
 * Adapter between the ai-engine's local `LeadDirectory` port and discovery's
 * public `LeadLookup` facade.
 *
 * This is the only ai-engine file that imports discovery. The facade returns no
 * contact details, and the tenant check is repeated here so a wiring mistake in
 * another module cannot leak a cross-tenant lead into a score.
 */
export class DiscoveryLeadDirectory implements LeadDirectory {
  constructor(private readonly leadLookup: LeadLookup) {}

  async findLead(tenantId: string, leadId: string): Promise<LeadDirectoryEntry | undefined> {
    const lead = await this.leadLookup.findLead(tenantId, leadId);
    if (lead === undefined) {
      return undefined;
    }
    if (lead.tenantId !== tenantId) {
      throw new AppError('Discovery lead lookup escaped tenant scope', {
        statusCode: 500,
        code: 'LEAD_DIRECTORY_SCOPE_VIOLATION',
      });
    }

    return {
      leadId: lead.leadId,
      tenantId: lead.tenantId,
      status: toStatus(lead.status),
      propertyType: lead.propertyType,
      capturedAt: lead.capturedAt,
    };
  }
}
