import { describe, expect, it, vi } from "vitest";
import { validateLinkedInSession } from "../src/linkedin/validate";
import type { Session } from "../src/sessions/types";

const session = (overrides: Partial<Session> = {}): Session => ({
  id: "acct-01",
  li_at: "li-at-secret",
  jsessionid: '"ajax:123"',
  ...overrides,
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("LinkedIn session validation", () => {
  it("accepts a Voyager /me payload and sends the CSRF/cookie pair", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        data: { "*miniProfile": "urn:li:fs_miniProfile:ABC" },
        included: [
          {
            $type: "com.linkedin.voyager.identity.shared.MiniProfile",
            entityUrn: "urn:li:fs_miniProfile:ABC",
            publicIdentifier: "tester",
          },
        ],
      }),
    );
    const result = await validateLinkedInSession(session(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ valid: true, publicIdentifier: "tester" });

    const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
    const init = calls[0]?.[1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["csrf-token"]).toBe("ajax:123");
    expect(headers.cookie).toContain('JSESSIONID="ajax:123"');
    expect(headers.cookie).toContain("li_at=li-at-secret");
    expect(init.redirect).toBe("manual");
  });

  it("accepts a plain miniProfile payload", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ miniProfile: { entityUrn: "urn:li:fs_miniProfile:1", publicIdentifier: "x" } }),
    );
    const result = await validateLinkedInSession(session(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.valid).toBe(true);
  });

  it("maps a redirect to auth_required", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 302 }));
    const result = await validateLinkedInSession(session(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ valid: false, reason: "auth_required" });
  });

  it("maps 401/403 to auth_required and 429/999 to rate_limited", async () => {
    for (const status of [401, 403]) {
      const fetchImpl = vi.fn(async () => new Response(null, { status }));
      await expect(
        validateLinkedInSession(session(), { fetchImpl: fetchImpl as unknown as typeof fetch }),
      ).resolves.toEqual({ valid: false, reason: "auth_required" });
    }
    for (const status of [429, 999]) {
      // Node's Response rejects status 999, so use a minimal response stub.
      const response = { status, ok: false, json: async () => null } as unknown as Response;
      const fetchImpl = vi.fn(async () => response);
      await expect(
        validateLinkedInSession(session(), { fetchImpl: fetchImpl as unknown as typeof fetch }),
      ).resolves.toEqual({ valid: false, reason: "rate_limited" });
    }
  });

  it("rejects a 200 response without a profile", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: {} }));
    const result = await validateLinkedInSession(session(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ valid: false, reason: "auth_required" });
  });

  it("never includes the cookie value in a network error", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("boom li-at-secret");
    });
    const result = await validateLinkedInSession(session(), {
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ valid: false, reason: "network_error" });
  });
});
