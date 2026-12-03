import type { AccountStore } from "./accounts/store";
import type { AccountRecord } from "./accounts/types";
import { accountAad, decryptSecret } from "./crypto";
import { WorseError, toStoredError } from "./errors";
import type { SessionProvider } from "./linkedin/provider";
import type { ValidationResult } from "./linkedin/validate";
import type { SessionStore } from "./sessions/sql";
import type { PublishResult, Session } from "./sessions/types";
import { validateSessions } from "./sessions/types";

export interface ProvisionDeps {
  accounts: AccountStore;
  sessions: SessionStore;
  provider: SessionProvider;
  key: CryptoKey;
  validateSession: (session: Session) => Promise<ValidationResult>;
  now?: () => Date;
}

export interface RefreshOutcome {
  accountId: string;
  sessionId: string;
  validation: ValidationResult;
  published: PublishResult;
}

export interface RefreshSummary {
  attempted: number;
  published: number;
  failed: number;
  results: Array<{ account_id: string; ok: boolean; error?: string }>;
}

function timestamp(deps: ProvisionDeps): string {
  return (deps.now?.() ?? new Date()).toISOString();
}

/**
 * Obtains a fresh cookie session for one account, validates it, and only then
 * publishes it. A failed attempt never replaces the previous stored session.
 */
export async function refreshAccount(
  deps: ProvisionDeps,
  account: AccountRecord,
): Promise<RefreshOutcome> {
  let session: Session;
  let validation: ValidationResult;
  try {
    const password = await decryptSecret(
      deps.key,
      account.passwordEnc,
      accountAad(account.id),
    );
    session = await deps.provider.create(account, password, {
      userAgent: account.userAgent,
    });
    validation = await deps.validateSession(session);
    if (!validation.valid) {
      throw new WorseError(
        `session_${validation.reason ?? "auth_required"}`,
        `LinkedIn rejected the refreshed session (${validation.reason ?? "auth_required"})`,
        502,
      );
    }
  } catch (error) {
    await deps.accounts.markRefresh(
      account.id,
      { ok: false, error: toStoredError(error) },
      timestamp(deps),
    );
    if (error instanceof WorseError) throw error;
    throw new WorseError("provision_failed", "could not provision a session", 502);
  }

  let published: PublishResult;
  try {
    published = await deps.sessions.publish([session]);
  } catch (error) {
    await deps.accounts.markRefresh(
      account.id,
      { ok: false, error: toStoredError(error) },
      timestamp(deps),
    );
    if (error instanceof WorseError) throw error;
    throw new WorseError("session_store_error", "could not publish the session", 500);
  }

  await deps.accounts.markRefresh(account.id, { ok: true }, timestamp(deps));
  return {
    accountId: account.id,
    sessionId: session.id,
    validation,
    published,
  };
}

export async function refreshAccountById(
  deps: ProvisionDeps,
  accountId: string,
): Promise<RefreshOutcome> {
  const account = await deps.accounts.get(accountId);
  if (!account) throw new WorseError("account_not_found", "account not found", 404);
  if (!account.enabled) {
    throw new WorseError("account_disabled", "account is disabled", 409);
  }
  return refreshAccount(deps, account);
}

/** Cron/administrative sweep. One failure does not stop the others. */
export async function refreshAllAccounts(deps: ProvisionDeps): Promise<RefreshSummary> {
  const accounts = (await deps.accounts.list()).filter((account) => account.enabled);
  const summary: RefreshSummary = { attempted: 0, published: 0, failed: 0, results: [] };
  for (const account of accounts) {
    summary.attempted++;
    try {
      await refreshAccount(deps, account);
      summary.published++;
      summary.results.push({ account_id: account.id, ok: true });
    } catch (error) {
      summary.failed++;
      summary.results.push({
        account_id: account.id,
        ok: false,
        error: toStoredError(error),
      });
    }
  }
  return summary;
}

/**
 * Imports already-authorized cookies (no browser). When `validate` is true,
 * the whole batch is rejected before anything is written if one session fails.
 */
export async function importSessions(
  deps: ProvisionDeps,
  sessions: Session[],
  options: { validate: boolean },
): Promise<PublishResult> {
  validateSessions(sessions);

  if (options.validate) {
    for (const session of sessions) {
      const result = await deps.validateSession(session);
      if (!result.valid) {
        throw new WorseError(
          "session_invalid",
          `session ${session.id} was rejected (${result.reason ?? "auth_required"})`,
          422,
        );
      }
    }
  }

  return deps.sessions.publish(sessions);
}
