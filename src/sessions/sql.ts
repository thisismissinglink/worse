import { WorseError } from "../errors";
import type { PublishResult, Session, SessionVersion } from "./types";
import { sessionPayload, validateSessions } from "./types";

export interface SqlResult<T> {
  rows: T[];
  rowCount?: number;
}

export interface SqlClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<SqlResult<T>>;
  transaction<T>(fn: (tx: SqlClient) => Promise<T>): Promise<T>;
}

export interface SessionStore {
  migrate(): Promise<void>;
  publish(sessions: Session[]): Promise<PublishResult>;
  list(valid: boolean): Promise<SessionVersion[]>;
  setValid(sessionId: string, valid: boolean): Promise<void>;
}

export const MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS session_versions (
 version_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 session_id TEXT NOT NULL,
 payload JSONB,
 valid BOOLEAN NOT NULL DEFAULT TRUE,
 imported_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 last_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 invalidated_at TIMESTAMPTZ,
 CONSTRAINT session_versions_valid_payload CHECK (NOT valid OR payload IS NOT NULL)
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS session_versions_one_valid
 ON session_versions(session_id) WHERE valid`,
  `CREATE INDEX IF NOT EXISTS session_versions_order
 ON session_versions(session_id, version_id DESC)`,
  `CREATE INDEX IF NOT EXISTS session_versions_list_order
 ON session_versions(valid, imported_at DESC, version_id DESC)`,
];

export const MIGRATION_SQL = MIGRATION_STATEMENTS.map((statement) => `${statement};`).join("\n");

interface LatestRow {
  version_id: number | string | bigint;
  valid: boolean;
  same: boolean;
}

interface VersionRow {
  version_id: number | string | bigint;
  session_id: string;
  valid: boolean;
  imported_at: string | Date;
  last_seen_at: string | Date;
  invalidated_at: string | Date | null;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

export interface PostgresSessionStoreOptions {
  /** Postgres advisory lock + table lock. Disable only for single-connection test engines. */
  lockTable?: boolean;
}

/**
 * Versioned session store:
 * - identical payload -> only last_seen_at moves
 * - changed payload -> old valid version is invalidated, new version is inserted
 * - a manually disabled session carries valid=false into its next version
 */
export class PostgresSessionStore implements SessionStore {
  private readonly lockTable: boolean;

  constructor(
    private readonly sql: SqlClient,
    options: PostgresSessionStoreOptions = {},
  ) {
    this.lockTable = options.lockTable ?? true;
  }

  async migrate(): Promise<void> {
    await this.sql.transaction(async (tx) => {
      if (this.lockTable) {
        await tx.query("SELECT pg_advisory_xact_lock(724193850)");
      }
      for (const statement of MIGRATION_STATEMENTS) {
        await tx.query(statement);
      }
    });
  }

  async publish(sessions: Session[]): Promise<PublishResult> {
    validateSessions(sessions);
    return this.sql.transaction(async (tx) => {
      if (this.lockTable) {
        await tx.query("LOCK TABLE session_versions IN SHARE ROW EXCLUSIVE MODE");
      }
      const result: PublishResult = { kept: 0, rotated: 0, inserted: 0 };
      for (const session of sessions) {
        const id = session.id.trim();
        const payload = sessionPayload(session);
        let latest: LatestRow | undefined;
        try {
          const existing = await tx.query<LatestRow>(
            `SELECT version_id, valid, COALESCE(payload = $2::jsonb, false) AS same
               FROM session_versions
              WHERE session_id = $1
              ORDER BY version_id DESC
              LIMIT 1
              FOR UPDATE`,
            [id, payload],
          );
          latest = existing.rows[0];
        } catch {
          throw new WorseError("session_store_error", "could not read the session store", 500);
        }

        if (latest && latest.same) {
          await this.exec(
            tx,
            "UPDATE session_versions SET last_seen_at = clock_timestamp() WHERE version_id = $1",
            [latest.version_id],
          );
          result.kept++;
          continue;
        }

        if (latest && latest.valid) {
          await this.exec(
            tx,
            "UPDATE session_versions SET valid = false, invalidated_at = clock_timestamp() WHERE version_id = $1",
            [latest.version_id],
          );
          result.rotated++;
        }

        const newValid = latest ? latest.valid : true;
        await this.exec(
          tx,
          `INSERT INTO session_versions
             (session_id, payload, valid, invalidated_at, imported_at, last_seen_at)
           VALUES ($1, $2::jsonb, $3,
                   CASE WHEN $3 THEN NULL ELSE clock_timestamp() END,
                   clock_timestamp(), clock_timestamp())`,
          [id, payload, newValid],
        );
        result.inserted++;
      }
      return result;
    });
  }

  async list(valid: boolean): Promise<SessionVersion[]> {
    try {
      const result = await this.sql.query<VersionRow>(
        `SELECT version_id, session_id, valid, imported_at, last_seen_at, invalidated_at
           FROM session_versions
          WHERE valid = $1
          ORDER BY imported_at DESC, version_id DESC`,
        [valid],
      );
      return result.rows.map((row) => ({
        version_id: Number(row.version_id),
        session_id: row.session_id,
        valid: row.valid,
        imported_at: iso(row.imported_at),
        last_seen_at: iso(row.last_seen_at),
        invalidated_at: row.invalidated_at === null ? null : iso(row.invalidated_at),
      }));
    } catch {
      throw new WorseError("session_store_error", "could not list sessions", 500);
    }
  }

  async setValid(sessionId: string, valid: boolean): Promise<void> {
    const id = sessionId.trim();
    if (id === "") throw new WorseError("invalid_session", "invalid session id");
    await this.sql.transaction(async (tx) => {
      if (this.lockTable) {
        await tx.query("LOCK TABLE session_versions IN SHARE ROW EXCLUSIVE MODE");
      }
      const result = await tx.query<{ version_id: number | string | bigint; payload: unknown }>(
        `SELECT version_id, payload
           FROM session_versions
          WHERE session_id = $1
          ORDER BY version_id DESC
          LIMIT 1
          FOR UPDATE`,
        [id],
      );
      const latest = result.rows[0];
      if (!latest) {
        throw new WorseError("session_not_found", "session not found", 404);
      }
      if (valid && latest.payload === null) {
        throw new WorseError("session_not_found", "latest session version has no payload", 409);
      }
      await this.exec(
        tx,
        `UPDATE session_versions
            SET valid = false,
                invalidated_at = CASE WHEN valid THEN clock_timestamp() ELSE invalidated_at END
          WHERE session_id = $1 AND valid`,
        [id],
      );
      if (valid) {
        await this.exec(
          tx,
          "UPDATE session_versions SET valid = true, invalidated_at = NULL WHERE version_id = $1",
          [latest.version_id],
        );
      }
    });
  }

  private async exec(tx: SqlClient, sql: string, params: unknown[]): Promise<void> {
    try {
      await tx.query(sql, params);
    } catch {
      throw new WorseError("session_store_error", "could not update the session store", 500);
    }
  }
}
