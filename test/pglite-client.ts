import { PGlite } from "@electric-sql/pglite";
import type { SqlClient, SqlResult } from "../src/sessions/sql";

/** Runs the real PostgreSQL SQL against PGlite (Postgres compiled to WASM). */
export class PgliteSqlClient implements SqlClient {
  constructor(private readonly db: PGlite) {}

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<SqlResult<T>> {
    const result = await this.db.query(sql, params as unknown[]);
    return {
      rows: result.rows as T[],
      ...(typeof result.affectedRows === "number" ? { rowCount: result.affectedRows } : {}),
    };
  }

  async transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    await this.db.exec("BEGIN");
    try {
      const result = await fn(this);
      await this.db.exec("COMMIT");
      return result;
    } catch (error) {
      await this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}
