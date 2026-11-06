/**
 * Status values mirrored from discovery's lead lifecycle. Re-declaring the
 * vocabulary here keeps the application port independent of discovery internals;
 * the infrastructure adapter maps the public `LeadLookupResult` onto it.
 */
export const LEAD_DIRECTORY_STATUSES = [
  'new',
  'contact_attempted',
  'qualified',
  'unqualified',
  'converted',
  'archived',
] as const;

export type LeadDirectoryStatus = (typeof LEAD_DIRECTORY_STATUSES)[number];

export interface LeadDirectoryEntry {
  readonly leadId: string;
  readonly tenantId: string;
  readonly status: LeadDirectoryStatus;
  readonly propertyType: string | null;
  readonly capturedAt: Date;
}

/**
 * Read-only lead directory used to resolve an existing discovery lead before it
 * is scored. The adapter is the only ai-engine file that imports the discovery
 * facade; the application layer depends on this local port.
 */
export interface LeadDirectory {
  findLead(tenantId: string, leadId: string): Promise<LeadDirectoryEntry | undefined>;
}
