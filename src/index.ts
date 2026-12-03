import { D1AccountStore } from "./accounts/d1";
import { createApp } from "./app";
import { importCredentialKey } from "./crypto";
import type { Env } from "./env";
import { BrowserSessionProvider } from "./linkedin/browser";
import { validateLinkedInSession } from "./linkedin/validate";
import { refreshAllAccounts } from "./provision";
import { PgSqlClient } from "./sessions/pg";
import { PostgresSessionStore } from "./sessions/sql";

interface Runtime {
  app: ReturnType<typeof createApp>;
  close(): Promise<void>;
}

async function buildRuntime(env: Env): Promise<Runtime> {
  if (!env.WORSE_ADMIN_TOKEN) {
    throw new Error("WORSE_ADMIN_TOKEN is required");
  }
  if (!env.HYPERDRIVE?.connectionString) {
    throw new Error("HYPERDRIVE binding is required");
  }
  const key = await importCredentialKey(env.WORSE_CREDENTIAL_KEY);
  const sql = new PgSqlClient(env.HYPERDRIVE.connectionString);
  const app = createApp({
    accounts: new D1AccountStore(env.DB),
    sessions: new PostgresSessionStore(sql),
    provider: new BrowserSessionProvider(env.BROWSER),
    key,
    adminToken: env.WORSE_ADMIN_TOKEN,
    validateSession: (session) =>
      validateLinkedInSession(session, {
        ...(env.WORSE_VALIDATE_URL ? { validateUrl: env.WORSE_VALIDATE_URL } : {}),
        ...(env.WORSE_USER_AGENT ? { userAgent: env.WORSE_USER_AGENT } : {}),
      }),
  });
  return { app, close: () => sql.close() };
}

function configError(message: string): Response {
  return new Response(JSON.stringify({ error: { code: "configuration_error", message } }), {
    status: 500,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    let runtime: Runtime;
    try {
      runtime = await buildRuntime(env);
    } catch (error) {
      const message = error instanceof Error ? error.message : "invalid configuration";
      return configError(message);
    }
    try {
      return await runtime.app.handle(request);
    } finally {
      ctx.waitUntil(runtime.close());
    }
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if ((env.WORSE_REFRESH_ENABLED ?? "true") === "false") return;
    let runtime: Runtime;
    try {
      runtime = await buildRuntime(env);
    } catch {
      return;
    }
    ctx.waitUntil(
      (async () => {
        try {
          await refreshAllAccounts(runtime.app.deps);
        } finally {
          await runtime.close();
        }
      })(),
    );
  },
};
