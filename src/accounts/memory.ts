import { WorseError } from "../errors";
import { newAccountId } from "./id";
import type { AccountStore } from "./store";
import type {
  AccountRecord,
  CreateAccountInput,
  RefreshMark,
  UpdateAccountPatch,
} from "./types";

export class MemoryAccountStore implements AccountStore {
  private readonly rows = new Map<string, AccountRecord>();

  async list(): Promise<AccountRecord[]> {
    return [...this.rows.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(id: string): Promise<AccountRecord | null> {
    return this.rows.get(id) ?? null;
  }

  async create(input: CreateAccountInput, now: string): Promise<AccountRecord> {
    for (const existing of this.rows.values()) {
      if (existing.email.toLowerCase() === input.email.toLowerCase()) {
        throw new WorseError("duplicate_account", "an account with that email already exists", 409);
      }
    }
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
    this.rows.set(record.id, record);
    return record;
  }

  async update(
    id: string,
    patch: UpdateAccountPatch,
    now: string,
  ): Promise<AccountRecord | null> {
    const current = this.rows.get(id);
    if (!current) return null;
    const next: AccountRecord = {
      ...current,
      ...(patch.passwordEnc !== undefined ? { passwordEnc: patch.passwordEnc } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      updatedAt: now,
    };
    if (patch.proxy !== undefined) {
      if (patch.proxy === null) delete next.proxy;
      else next.proxy = patch.proxy;
    }
    if (patch.userAgent !== undefined) {
      if (patch.userAgent === null) delete next.userAgent;
      else next.userAgent = patch.userAgent;
    }
    this.rows.set(id, next);
    return next;
  }

  async remove(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async markRefresh(id: string, mark: RefreshMark, now: string): Promise<void> {
    const current = this.rows.get(id);
    if (!current) return;
    const next: AccountRecord = { ...current, lastRefreshAt: now, updatedAt: now };
    if (mark.ok) delete next.lastError;
    else next.lastError = mark.error ?? "refresh_failed";
    this.rows.set(id, next);
  }
}
