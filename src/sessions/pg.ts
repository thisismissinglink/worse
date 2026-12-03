import pg from "pg";
import { WorseError } from "../errors";
import type { SqlClient, SqlResult } from "./sql";

type PgClient = pg.PoolClient;

class PgTransaction implements SqlClient {
  constructor(private readonly client: PgClient) {}

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<SqlResult<T>> {
    const result = await this.client.query(sql, params);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? undefined };
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

/**
 * Postgres access over a Hyperdrive connection string.
 * Set `max` low: Hyperdrive already pools connections at the edge.
 */
export class PgSqlClient implements SqlClient {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    if (!connectionString) {
      throw new WorseError("database_unavailable", "Hyperdrive connection string is missing", 500);
    }
    this.pool = new pg.Pool({ connectionString, max: 4, idleTimeoutMillis: 5_000 });
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<SqlResult<T>> {
    const result = await this.pool.query(sql, params);
    return { rows: result.rows as T[], rowCount: result.rowCount ?? undefined };
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(new PgTransaction(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
