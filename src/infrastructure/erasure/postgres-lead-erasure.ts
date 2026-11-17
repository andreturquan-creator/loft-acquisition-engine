import type { Database } from '../../shared/ports/database.js';
import type { LeadErasureSink } from '../../shared/ports/lead-erasure.js';

/**
 * Scrubs the copies of an enquiry that live outside the discovery schema.
 *
 * An outreach message stores the recipient address and a rendered body, both of
 * which identify the household. Delivery facts (status, timestamps, failure
 * codes) are kept so the operational history and any lawful record survive,
 * but the personal content is replaced with a marker.
 */
export class PostgresLeadErasure implements LeadErasureSink {
  constructor(private readonly database: Database) {}

  async scrubLead(tenantId: string, leadId: string): Promise<void> {
    await this.database.query(
      `UPDATE outreach.messages
       SET recipient = '[erased]',
           body = '[erased]',
           subject = NULL,
           provider_parameters = '{}'
       WHERE tenant_id = $1 AND lead_id = $2`,
      [tenantId, leadId],
    );
  }
}
