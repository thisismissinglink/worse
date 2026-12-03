import { describe, expect, it, vi } from "vitest";
import { MemoryAccountStore } from "../src/accounts/memory";
import type { AccountRecord } from "../src/accounts/types";
import { createApp, type AppDeps } from "../src/app";
import { accountAad, decryptSecret, importCredentialKey } from "../src/crypto";
import type { ValidationResult } from "../src/linkedin/validate";
import { MemorySessionStore } from "../src/sessions/memory";

const KEY = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
const TOKEN = "test-token";

async function harness(overrides: Partial<AppDeps> = {}) {
  const key = await importCredentialKey(KEY);
  const accounts = new MemoryAccountStore();
  const sessions = new MemorySessionStore(() => new Date("2026-12-02T00:00:00Z"));
  let seenPassword = "";
  const provider = {
    name: "fake",
    create: vi.fn(async (account: AccountRecord, password: string) => {
      seenPassword = password;
      return {
        id: account.id,
        li_at: `li-at-${account.id}`,
        jsessionid: "ajax:99",
        bcookie: '"v=2&abc"',
      };
    }),
  };
  const deps: AppDeps = {
    accounts,
    sessions,
    provider,
    key,
    adminToken: TOKEN,
    validateSession: vi.fn(async () => ({
      valid: true,
      memberId: "urn:li:member:1",
      publicIdentifier: "tester",
    })),
    now: () => new Date("2026-12-02T00:00:00Z"),
    ...overrides,
  };
  const app = createApp(deps);
  return { app, deps, accounts, sessions, provider, seenPassword: () => seenPassword };
}

function call(
  app: ReturnType<typeof createApp>,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? TOKEN}`;
  return app.handle(
    new Request(`https://worse.test${path}`, {
      method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
  );
}

describe("worse HTTP API", () => {
  it("exposes health without auth and rejects everything else", async () => {
    const { app } = await harness();
    expect((await call(app, "GET", "/healthz", { token: null })).status).toBe(200);
    expect((await call(app, "GET", "/accounts", { token: null })).status).toBe(401);
    expect((await call(app, "GET", "/accounts", { token: "wrong" })).status).toBe(401);
  });

  it("stores only encrypted passwords and never returns them", async () => {
    const { app, accounts, deps } = await harness();
    const response = await call(app, "POST", "/accounts", {
      body: { email: "user@example.com", password: "hunter2" },
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as { account: { id: string } };
    const id = body.account.id;
    expect(JSON.stringify(body)).not.toContain("hunter2");

    const stored = await accounts.get(id);
    expect(stored).not.toBeNull();
    expect(stored?.passwordEnc).not.toContain("hunter2");
    expect(await decryptSecret(deps.key, stored?.passwordEnc ?? "", accountAad(id))).toBe(
      "hunter2",
    );

    const list = await call(app, "GET", "/accounts");
    const listBody = await list.text();
    expect(listBody).not.toContain("hunter2");
    expect(listBody).not.toContain("password_enc");
    expect(listBody).toContain("user@example.com");
  });

  it("rejects duplicate emails", async () => {
    const { app } = await harness();
    await call(app, "POST", "/accounts", { body: { email: "user@example.com", password: "a" } });
    const duplicate = await call(app, "POST", "/accounts", {
      body: { email: "user@example.com", password: "b" },
    });
    expect(duplicate.status).toBe(409);
  });

  it("refreshes with the decrypted password and publishes only valid sessions", async () => {
    const { app, sessions, seenPassword } = await harness();
    const created = (await (
      await call(app, "POST", "/accounts", {
        body: { email: "user@example.com", password: "hunter2", proxy: "socks5://p:1" },
      })
    ).json()) as { account: { id: string } };

    const response = await call(app, "POST", `/accounts/${created.account.id}/refresh`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      validation: { member_id: string };
      published: { inserted: number };
    };
    expect(body.ok).toBe(true);
    expect(body.validation.member_id).toBe("urn:li:member:1");
    expect(body.published.inserted).toBe(1);
    expect(seenPassword()).toBe("hunter2");
    expect(sessions.latestPayload(created.account.id)).toContain("li_at");
  });

  it("leaves the previous session untouched when validation fails", async () => {
    const { app, sessions, accounts } = await harness({
      validateSession: vi.fn(async (): Promise<ValidationResult> => ({
        valid: false,
        reason: "auth_required",
      })),
    });
    const created = (await (
      await call(app, "POST", "/accounts", {
        body: { email: "user@example.com", password: "hunter2" },
      })
    ).json()) as { account: { id: string } };

    const response = await call(app, "POST", `/accounts/${created.account.id}/refresh`);
    expect(response.status).toBe(502);
    expect(await sessions.list(true)).toHaveLength(0);
    expect((await accounts.get(created.account.id))?.lastError).toContain("auth_required");
  });

  it("validates an imported batch before writing anything", async () => {
    const { app, sessions } = await harness({
      validateSession: vi.fn(async (): Promise<ValidationResult> => ({
        valid: false,
        reason: "rate_limited",
      })),
    });
    const rejected = await call(app, "POST", "/sessions/import", {
      body: { sessions: [{ id: "acct-01", li_at: "x", jsessionid: "ajax:1" }] },
    });
    expect(rejected.status).toBe(422);
    expect(await sessions.list(true)).toHaveLength(0);

    const accepted = await call(app, "POST", "/sessions/import", {
      body: { validate: false, sessions: [{ id: "acct-01", li_at: "x", jsessionid: "ajax:1" }] },
    });
    expect(accepted.status).toBe(200);
    expect(await sessions.list(true)).toHaveLength(1);
  });

  it("runs a sequential refresh sweep and reports per-account failures", async () => {
    const accounts = new MemoryAccountStore();
    let calls = 0;
    const { app, sessions } = await harness({
      accounts,
      provider: {
        name: "fake",
        create: vi.fn(async (account: AccountRecord) => {
          calls++;
          if (calls === 2) throw new Error("timeout");
          return { id: account.id, li_at: "x", jsessionid: "ajax:1" };
        }),
      },
    });
    await call(app, "POST", "/accounts", { body: { email: "a@example.com", password: "a" } });
    await call(app, "POST", "/accounts", { body: { email: "b@example.com", password: "b" } });

    const response = await call(app, "POST", "/admin/refresh-all");
    const body = (await response.json()) as {
      summary: { attempted: number; published: number; failed: number };
    };
    expect(body.summary).toMatchObject({ attempted: 2, published: 1, failed: 1 });
    expect(await sessions.list(true)).toHaveLength(1);
  });

  it("updates a password, disables an account, and deletes it", async () => {
    const { app, accounts, deps } = await harness();
    const created = (await (
      await call(app, "POST", "/accounts", {
        body: { email: "user@example.com", password: "old" },
      })
    ).json()) as { account: { id: string } };
    const id = created.account.id;

    const patched = await call(app, "PATCH", `/accounts/${id}`, {
      body: { password: "new", enabled: false },
    });
    expect(patched.status).toBe(200);
    const stored = await accounts.get(id);
    expect(stored?.enabled).toBe(false);
    expect(await decryptSecret(deps.key, stored?.passwordEnc ?? "", accountAad(id))).toBe("new");

    const refresh = await call(app, "POST", `/accounts/${id}/refresh`);
    expect(refresh.status).toBe(409);

    expect((await call(app, "DELETE", `/accounts/${id}`)).status).toBe(200);
    expect(await accounts.get(id)).toBeNull();
  });

  it("exposes version metadata but not payloads", async () => {
    const { app } = await harness();
    await call(app, "POST", "/sessions/import", {
      body: { validate: false, sessions: [{ id: "acct-01", li_at: "x", jsessionid: "ajax:1" }] },
    });
    const response = await call(app, "GET", "/sessions?valid=true");
    const text = await response.text();
    expect(text).toContain("acct-01");
    expect(text).not.toContain('"li_at"');
  });
});
