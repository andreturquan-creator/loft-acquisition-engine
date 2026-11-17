import type { AuditEntry, AuditLogger } from '../../shared/ports/audit.js';
import type { Database } from '../../shared/ports/database.js';
import type { Logger } from '../../shared/ports/logger.js';

/**
 * Append-only audit adapter.
 *
 * A failed audit insert is logged at error level but never rethrown: losing a
 * homeowner enquiry or a won deal because the audit table was momentarily
 * unavailable would be worse than a gap that is visible in the error stream.
 * The database trigger enforces append-only at the storage layer regardless.
 */
export class PostgresAuditLogger implements AuditLogger {
  constructor(
    private readonly database: Database,
    private readonly logger: Logger,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.database.query(
        `INSERT INTO shared.audit_log (
           tenant_id, actor_user_id, action, resource_type, resource_id, metadata,
           request_id, occurred_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [
          entry.tenantId,
          entry.actorUserId,
          entry.action,
          entry.resourceType,
          entry.resourceId,
          JSON.stringify(entry.metadata ?? {}) ?? '{}',
          entry.requestId ?? null,
          entry.occurredAt,
        ],
      );
    } catch (error) {
      this.logger.error(
        {
          err: error,
          action: entry.action,
          resourceType: entry.resourceType,
          resourceId: entry.resourceId,
          tenantId: entry.tenantId,
        },
        'audit record could not be written',
      );
    }
  }
}
