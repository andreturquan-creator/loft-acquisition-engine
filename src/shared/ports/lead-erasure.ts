/**
 * Removes a lead's personal data from contexts that stored their own copy.
 *
 * Erasure cannot be owned by the discovery module alone: an enquiry is copied
 * into the outbox (scrubbed by discovery) and into outreach messages, which
 * belong to a different bounded context. Rather than let discovery reach across
 * schemas, the composition root injects this port.
 */
export interface LeadErasureSink {
  scrubLead(tenantId: string, leadId: string): Promise<void>;
}
