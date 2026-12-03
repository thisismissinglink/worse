import { describe, expect, it, vi } from "vitest";
import type { AccountRecord } from "../src/accounts/types";
import {
  BrowserSessionProvider,
  type Browser,
  type BrowserCookie,
  type BrowserPage,
} from "../src/linkedin/browser";
import { WorseError } from "../src/errors";

const account: AccountRecord = {
  id: "acct_test",
  email: "user@example.com",
  passwordEnc: "unused",
  enabled: true,
  createdAt: "2026-12-02T00:00:00Z",
  updatedAt: "2026-12-02T00:00:00Z",
};

interface FakeOptions {
  urlAfter?: string;
  cookies?: BrowserCookie[];
  bodyText?: string;
}

function fakeBrowser(options: FakeOptions): {
  browser: Browser;
  page: BrowserPage;
  close: ReturnType<typeof vi.fn>;
} {
  const close = vi.fn(async () => undefined);
  const page: BrowserPage = {
    goto: vi.fn(async () => undefined),
    waitForSelector: vi.fn(async () => undefined),
    type: vi.fn(async () => undefined),
    click: vi.fn(async () => undefined),
    waitForNavigation: vi.fn(async () => undefined),
    waitForNetworkIdle: vi.fn(async () => undefined),
    url: () => options.urlAfter ?? "https://www.linkedin.com/feed/",
    cookies: vi.fn(async () => options.cookies ?? []),
    evaluate: vi.fn(async () => options.bodyText ?? "") as BrowserPage["evaluate"],
  };
  const browser: Browser = { newPage: async () => page, close };
  return { browser, page, close };
}

describe("BrowserSessionProvider", () => {
  it("fills the real login form and returns the session cookies", async () => {
    const { browser, page, close } = fakeBrowser({
      cookies: [
        { name: "li_at", value: "li-at-value" },
        { name: "JSESSIONID", value: "ajax:123" },
        { name: "bcookie", value: '"v=2&abc"' },
        { name: "bscookie", value: '"v=1&xyz"' },
      ],
    });
    const provider = new BrowserSessionProvider("binding", {
      launch: async () => browser,
    });

    const session = await provider.create(account, "hunter2");
    expect(session).toEqual({
      id: "acct_test",
      li_at: "li-at-value",
      jsessionid: "ajax:123",
      bcookie: '"v=2&abc"',
      bscookie: '"v=1&xyz"',
    });
    expect(page.type).toHaveBeenNthCalledWith(1, expect.any(String), "user@example.com", {
      delay: 20,
    });
    expect(page.type).toHaveBeenNthCalledWith(2, expect.any(String), "hunter2", { delay: 20 });
    expect(close).toHaveBeenCalledOnce();
  });

  it("fails closed on a checkpoint", async () => {
    const { browser } = fakeBrowser({
      urlAfter: "https://www.linkedin.com/checkpoint/challenge/abc",
      bodyText: "Enter the code we sent to your phone",
    });
    const provider = new BrowserSessionProvider("binding", { launch: async () => browser });
    await expect(provider.create(account, "hunter2")).rejects.toMatchObject({
      code: "login_challenge",
    });
  });

  it("reports invalid credentials without echoing the password", async () => {
    const { browser } = fakeBrowser({
      urlAfter: "https://www.linkedin.com/login?error=1",
      bodyText: "La contraseña o el email son incorrectos.",
    });
    const provider = new BrowserSessionProvider("binding", { launch: async () => browser });
    const error = await provider.create(account, "hunter2").catch((value) => value);
    expect(error).toBeInstanceOf(WorseError);
    expect(error.code).toBe("invalid_credentials");
    expect(String(error.message)).not.toContain("hunter2");
  });

  it("rejects a login that completes without li_at", async () => {
    const { browser } = fakeBrowser({
      cookies: [{ name: "JSESSIONID", value: "ajax:123" }],
    });
    const provider = new BrowserSessionProvider("binding", {
      launch: async () => browser,
      cookiePoll: { attempts: 1, intervalMs: 0 },
    });
    await expect(provider.create(account, "hunter2")).rejects.toMatchObject({
      code: "missing_session_cookie",
    });
  });

  it("reports a missing Browser Rendering binding", async () => {
    const provider = new BrowserSessionProvider(undefined);
    await expect(provider.create(account, "hunter2")).rejects.toMatchObject({
      code: "provider_unavailable",
    });
  });
});
