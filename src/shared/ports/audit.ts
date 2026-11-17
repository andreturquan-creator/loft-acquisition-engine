/**
 * Audit trail port.
 *
 * Modules record security- and commercially-significant mutations here. The
 * adapter is injected by the composition root, so no module imports a concrete
 * logger, database or table.
 *
 * `record` must never be the reason a business transaction fails: callers
 * await it inside the same use case, so an implementation should be an
 * append-only insert with no external I/O. The composition-root adapter also
 * swallows and logs its own failures for that reason.
 */
export interface AuditEntry {
  /** Null only for platform-level operations that are not tenant-scoped. */
  readonly tenantId: string | null;
  /** Null for unauthenticated actors such as a public homeowner enquiry. */
  readonly actorUserId: string | null;
  /** Dotted, stable action name, e.g. `crm.appointment.created`. */
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly requestId?: string;
  readonly occurredAt: Date;
}

export interface AuditLogger {
  record(entry: AuditEntry): Promise<void>;
}

/** Used by tests and isolated module harnesses that do not wire persistence. */
export const noopAuditLogger: AuditLogger = {
  record: () => Promise.resolve(),
};
