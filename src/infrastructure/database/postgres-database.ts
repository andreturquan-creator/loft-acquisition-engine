import { Pool, type PoolClient, type PoolConfig } from 'pg';
import type { AppConfig } from '../../config/env.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseQueryResult,
} from '../../shared/ports/database.js';
import type { Logger } from '../../shared/ports/logger.js';

class PostgresTransaction implements DatabaseExecutor {
  constructor(private readonly client: PoolClient) {}

  async query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<DatabaseQueryResult<Row>> {
    const result = await this.client.query<Row>(
      sql,
      params === undefined ? undefined : [...params],
    );
    return {
      rows: result.rows,
      rowCount: result.rowCount,
    };
  }
}

export class PostgresDatabase implements Database {
  private readonly pool: Pool;

  constructor(
    config: AppConfig['database'],
    private readonly logger: Logger,
  ) {
    const poolConfig: PoolConfig = {
      connectionString: config.url,
      max: config.poolMax,
      connectionTimeoutMillis: config.connectionTimeoutMs,
      application_name: 'loft-acquisition-engine',
      // A startup `options` packet is rejected by transaction-mode poolers such
      // as Neon's `-pooler` endpoint ("unsupported startup parameter in
      // options"), and a session-level `SET` does not survive pooling either.
      // `query_timeout` enforces the same budget on the client side, so it works
      // against both pooled and direct endpoints.
      query_timeout: config.statementTimeoutMs,
    };

    if (config.ssl) {
      poolConfig.ssl = { rejectUnauthorized: true };
    }

    this.pool = new Pool(poolConfig);
    this.pool.on('error', (error) => {
      this.logger.error({ err: error }, 'idle PostgreSQL client failed');
    });
  }

  async query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<DatabaseQueryResult<Row>> {
    const result = await this.pool.query<Row>(sql, params === undefined ? undefined : [...params]);
    return {
      rows: result.rows,
      rowCount: result.rowCount,
    };
  }

  async transaction<Result>(
    work: (transaction: DatabaseExecutor) => Promise<Result>,
  ): Promise<Result> {
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      const result = await work(new PostgresTransaction(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        this.logger.error({ err: rollbackError }, 'failed to roll back PostgreSQL transaction');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
