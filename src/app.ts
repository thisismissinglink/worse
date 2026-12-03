import { newAccountId } from "./accounts/id";
import type { UpdateAccountPatch } from "./accounts/types";
import { toPublicAccount } from "./accounts/types";
import { accountAad, encryptSecret } from "./crypto";
import { WorseError, toPublicError } from "./errors";
import type { ProvisionDeps } from "./provision";
import { importSessions, refreshAccountById, refreshAllAccounts } from "./provision";
import type { Session } from "./sessions/types";
import { validateSessions } from "./sessions/types";

const MAX_BODY_BYTES = 64 * 1024;
const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);

export interface AppDeps extends ProvisionDeps {
  adminToken: string;
}

export interface WorseApp {
  deps: AppDeps;
  handle(request: Request): Promise<Response>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function errorResponse(error: unknown): Response {
  const publicError = toPublicError(error);
  return json(publicError.status, {
    error: { code: publicError.code, message: publicError.message },
  });
}

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([digest(left), digest(right)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function authorized(request: Request, token: string): Promise<boolean> {
  if (token === "") return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  return constantTimeEqual(header.slice("Bearer ".length), token);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new WorseError("payload_too_large", "request body is too large", 413);
  }
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new WorseError("payload_too_large", "request body is too large", 413);
  }
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new WorseError("invalid_json", "request body must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorseError("invalid_json", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function requireString(body: Record<string, unknown>, key: string, max = 512): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new WorseError("invalid_request", `${key} is required`);
  }
  if (value.length > max) {
    throw new WorseError("invalid_request", `${key} is too long`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
  max = 512,
): string | null | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max) {
    throw new WorseError("invalid_request", `${key} must be a string`);
  }
  return value;
}

function validProxy(value: string): boolean {
  try {
    const url = new URL(value);
    return PROXY_SCHEMES.has(url.protocol) && url.hostname !== "";
  } catch {
    return false;
  }
}

function parseProxy(body: Record<string, unknown>): string | null | undefined {
  const value = optionalString(body, "proxy", 1024);
  if (value === undefined || value === null) return value;
  if (!validProxy(value)) throw new WorseError("invalid_request", "proxy url is invalid");
  return value;
}

function parseSession(value: unknown): Session {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WorseError("invalid_session", "each session must be an object");
  }
  const input = value as Record<string, unknown>;
  const session: Session = {
    id: requireString(input, "id", 128),
    li_at: requireString(input, "li_at", 8192),
    jsessionid: requireString(input, "jsessionid", 512),
  };
  const bcookie = optionalString(input, "bcookie", 4096);
  const bscookie = optionalString(input, "bscookie", 4096);
  const proxy = optionalString(input, "proxy", 1024);
  const userAgent = optionalString(input, "user_agent", 1024);
  if (bcookie) session.bcookie = bcookie;
  if (bscookie) session.bscookie = bscookie;
  if (proxy) {
    if (!validProxy(proxy)) throw new WorseError("invalid_session", "proxy url is invalid");
    session.proxy = proxy;
  }
  if (userAgent) session.user_agent = userAgent;
  return session;
}

function idFromPath(path: string, pattern: RegExp): string | null {
  const match = pattern.exec(path);
  if (!match) return null;
  const id = match[1] ?? "";
  if (!ID_PATTERN.test(id)) throw new WorseError("invalid_request", "invalid id");
  return id;
}

export function createApp(deps: AppDeps): WorseApp {
  async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();

      if (method === "GET" && path === "/healthz") {
        return json(200, { ok: true });
      }

      if (!(await authorized(request, deps.adminToken))) {
        return json(401, {
          error: { code: "unauthorized", message: "missing or invalid bearer token" },
        });
      }

      if (method === "POST" && path === "/admin/migrate") {
        await deps.sessions.migrate();
        return json(200, { migrated: true });
      }

      if (method === "POST" && path === "/admin/refresh-all") {
        const summary = await refreshAllAccounts(deps);
        return json(200, { summary });
      }

      if (path === "/accounts") {
        if (method === "GET") {
          const accounts = await deps.accounts.list();
          return json(200, { accounts: accounts.map(toPublicAccount) });
        }
        if (method === "POST") {
          const body = await readJson(request);
          const email = requireString(body, "email", 320).trim().toLowerCase();
          if (!EMAIL_PATTERN.test(email)) {
            throw new WorseError("invalid_request", "email is invalid");
          }
          const password = requireString(body, "password", 512);
          const proxy = parseProxy(body);
          const userAgent = optionalString(body, "user_agent", 1024);
          if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
            throw new WorseError("invalid_request", "enabled must be a boolean");
          }
          const enabled = body.enabled === undefined ? true : body.enabled;
          const id = newAccountId();
          const passwordEnc = await encryptSecret(deps.key, password, accountAad(id));
          const account = await deps.accounts.create(
            {
              id,
              email,
              passwordEnc,
              ...(proxy ? { proxy } : {}),
              ...(userAgent ? { userAgent } : {}),
              enabled,
            },
            new Date().toISOString(),
          );
          return json(201, { account: toPublicAccount(account) });
        }
      }

      const accountPath = idFromPath(path, /^\/accounts\/([^/]+)$/);
      if (accountPath) {
        if (method === "GET") {
          const account = await deps.accounts.get(accountPath);
          if (!account) throw new WorseError("account_not_found", "account not found", 404);
          return json(200, { account: toPublicAccount(account) });
        }
        if (method === "PATCH") {
          const body = await readJson(request);
          const patch: UpdateAccountPatch = {};
          if (body.password !== undefined) {
            const password = requireString(body, "password", 512);
            patch.passwordEnc = await encryptSecret(
              deps.key,
              password,
              accountAad(accountPath),
            );
          }
          const proxy = parseProxy(body);
          if (proxy !== undefined) patch.proxy = proxy;
          const userAgent = optionalString(body, "user_agent", 1024);
          if (userAgent !== undefined) patch.userAgent = userAgent;
          if (body.enabled !== undefined) {
            if (typeof body.enabled !== "boolean") {
              throw new WorseError("invalid_request", "enabled must be a boolean");
            }
            patch.enabled = body.enabled;
          }
          if (Object.keys(patch).length === 0) {
            throw new WorseError("invalid_request", "no supported fields supplied");
          }
          const account = await deps.accounts.update(
            accountPath,
            patch,
            new Date().toISOString(),
          );
          if (!account) throw new WorseError("account_not_found", "account not found", 404);
          return json(200, { account: toPublicAccount(account) });
        }
        if (method === "DELETE") {
          const deleted = await deps.accounts.remove(accountPath);
          if (!deleted) throw new WorseError("account_not_found", "account not found", 404);
          return json(200, { deleted: true });
        }
      }

      const refreshPath = idFromPath(path, /^\/accounts\/([^/]+)\/refresh$/);
      if (refreshPath && method === "POST") {
        const outcome = await refreshAccountById(deps, refreshPath);
        return json(200, {
          ok: true,
          account_id: outcome.accountId,
          session_id: outcome.sessionId,
          validation: {
            valid: outcome.validation.valid,
            member_id: outcome.validation.memberId ?? "",
            public_identifier: outcome.validation.publicIdentifier ?? "",
          },
          published: outcome.published,
        });
      }

      if (path === "/sessions/import" && method === "POST") {
        const body = await readJson(request);
        if (!Array.isArray(body.sessions) || body.sessions.length === 0) {
          throw new WorseError("invalid_request", "sessions must be a non-empty array");
        }
        if (body.sessions.length > 100) {
          throw new WorseError("invalid_request", "at most 100 sessions per request");
        }
        const sessions = body.sessions.map(parseSession);
        validateSessions(sessions);
        if (body.validate !== undefined && typeof body.validate !== "boolean") {
          throw new WorseError("invalid_request", "validate must be a boolean");
        }
        const published = await importSessions(deps, sessions, {
          validate: body.validate !== false,
        });
        return json(200, { published });
      }

      if (path === "/sessions" && method === "GET") {
        const raw = url.searchParams.get("valid") ?? "true";
        if (raw !== "true" && raw !== "false") {
          throw new WorseError("invalid_request", "valid must be true or false");
        }
        const sessions = await deps.sessions.list(raw === "true");
        return json(200, { sessions });
      }

      const validityPath = idFromPath(path, /^\/sessions\/([^/]+)\/valid$/);
      if (validityPath && method === "POST") {
        const body = await readJson(request);
        if (typeof body.valid !== "boolean") {
          throw new WorseError("invalid_request", "valid must be a boolean");
        }
        await deps.sessions.setValid(validityPath, body.valid);
        return json(200, { updated: true });
      }

      throw new WorseError("not_found", "route not found", 404);
    } catch (error) {
      return errorResponse(error);
    }
  }

  return { deps, handle };
}
