export interface DatabaseQueryResult<Row> {
  readonly rows: Row[];
  readonly rowCount: number | null;
}

/**
 * The only database surface a module receives. Repositories are module-owned
 * adapters; no module imports another module's repository or tables.
 */
export interface DatabaseExecutor {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<DatabaseQueryResult<Row>>;
}

export interface Database extends DatabaseExecutor {
  transaction<Result>(work: (transaction: DatabaseExecutor) => Promise<Result>): Promise<Result>;
  ping(): Promise<void>;
  close(): Promise<void>;
}
