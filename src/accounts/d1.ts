import { WorseError } from "../errors";
import { newAccountId } from "./id";
import type { AccountStore } from "./store";
import type {
  AccountRecord,
  CreateAccountInput,
  RefreshMark,
  UpdateAccountPatch,
} from "./types";

interface AccountRow {
  id: string;
  email: string;
  password_enc: string;
  proxy: string | null;
  user_agent: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_refresh_at: string | null;
  last_error: string | null;
}

function fromRow(row: AccountRow): AccountRecord {
  return {
    id: row.id,
    email: row.email,
    passwordEnc: row.password_enc,
    ...(row.proxy !== null ? { proxy: row.proxy } : {}),
    ...(row.user_agent !== null ? { userAgent: row.user_agent } : {}),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_refresh_at !== null ? { lastRefreshAt: row.last_refresh_at } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
  };
}

export class D1AccountStore implements AccountStore {
  constructor(private readonly db: D1Database) {}

  async list(): Promise<AccountRecord[]> {
    const result = await this.db
      .prepare("SELECT * FROM accounts ORDER BY created_at ASC")
      .all<AccountRow>();
    return (result.results ?? []).map(fromRow);
  }

  async get(id: string): Promise<AccountRecord | null> {
    const row = await this.db
      .prepare("SELECT * FROM accounts WHERE id = ?")
      .bind(id)
      .first<AccountRow>();
    return row ? fromRow(row) : null;
  }

  async create(input: CreateAccountInput, now: string): Promise<AccountRecord> {
    const record: AccountRecord = {
      id: input.id ?? newAccountId(),
      email: input.email,
      passwordEnc: input.passwordEnc,
      ...(input.proxy ? { proxy: input.proxy } : {}),
      ...(input.userAgent ? { userAgent: input.userAgent } : {}),
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.db
        .prepare(
          `INSERT INTO accounts
             (id,email,password_enc,proxy,user_agent,enabled,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .bind(
          record.id,
          record.email,
          record.passwordEnc,
          record.proxy ?? null,
          record.userAgent ?? null,
          record.enabled ? 1 : 0,
          record.createdAt,
          record.updatedAt,
        )
        .run();
    } catch (error) {
      if (/unique/i.test(String(error))) {
        throw new WorseError("duplicate_account", "an account with that email already exists", 409);
      }
      throw new WorseError("account_store_error", "could not create the account", 500);
    }
    return record;
  }

  async update(
    id: string,
    patch: UpdateAccountPatch,
    now: string,
  ): Promise<AccountRecord | null> {
    if ((await this.get(id)) === null) return null;

    const sets: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    if (patch.passwordEnc !== undefined) {
      sets.push("password_enc = ?");
      values.push(patch.passwordEnc);
    }
    if (patch.proxy !== undefined) {
      sets.push("proxy = ?");
      values.push(patch.proxy);
    }
    if (patch.userAgent !== undefined) {
      sets.push("user_agent = ?");
      values.push(patch.userAgent);
    }
    if (patch.enabled !== undefined) {
      sets.push("enabled = ?");
      values.push(patch.enabled ? 1 : 0);
    }
    values.push(id);
    try {
      await this.db
        .prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`)
        .bind(...values)
        .run();
    } catch {
      throw new WorseError("account_store_error", "could not update the account", 500);
    }
    return this.get(id);
  }

  async remove(id: string): Promise<boolean> {
    const result = await this.db.prepare("DELETE FROM accounts WHERE id = ?").bind(id).run();
    return (result.meta?.changes ?? 0) > 0;
  }

  async markRefresh(id: string, mark: RefreshMark, now: string): Promise<void> {
    try {
      await this.db
        .prepare("UPDATE accounts SET last_refresh_at = ?, last_error = ?, updated_at = ? WHERE id = ?")
        .bind(now, mark.ok ? null : (mark.error ?? "refresh_failed"), now, id)
        .run();
    } catch {
      // A bookkeeping failure must not hide the provisioning outcome.
    }
  }
}
