import type { AccountRecord } from "../accounts/types";
import { WorseError } from "../errors";
import type { Session } from "../sessions/types";
import type { ProviderContext, SessionProvider } from "./provider";

export interface BrowserCookie {
  name: string;
  value: string;
  domain?: string;
}

export interface BrowserPage {
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForSelector(selector: string, options?: Record<string, unknown>): Promise<unknown>;
  type(selector: string, text: string, options?: Record<string, unknown>): Promise<void>;
  click(selector: string): Promise<void>;
  waitForNavigation(options?: Record<string, unknown>): Promise<unknown>;
  waitForNetworkIdle(options?: Record<string, unknown>): Promise<unknown>;
  url(): string;
  cookies(): Promise<BrowserCookie[]>;
  evaluate<T>(fn: () => T): Promise<T>;
}

export interface Browser {
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
}

interface PuppeteerModule {
  launch(binding: unknown): Promise<Browser>;
}

export interface BrowserProviderOptions {
  /** Test seam. Defaults to @cloudflare/puppeteer. */
  launch?: (binding: unknown) => Promise<Browser>;
  loginUrl?: string;
  userAgent?: string;
  /** How long to wait for the auth redirect to write li_at. */
  cookiePoll?: { attempts?: number; intervalMs?: number };
}

const USERNAME_SELECTOR = 'input#username, input[name="session_key"]';
const PASSWORD_SELECTOR = 'input#password, input[name="session_password"]';
const SUBMIT_SELECTOR = 'button[type="submit"]';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Logs in through LinkedIn's real login page in Cloudflare Browser Rendering.
 * LinkedIn's own JavaScript performs the password encryption; Worse never
 * reimplements the private login protocol and never tries to bypass a
 * checkpoint, CAPTCHA, or MFA prompt. Such a prompt fails closed.
 */
export class BrowserSessionProvider implements SessionProvider {
  readonly name = "cloudflare-browser";

  constructor(
    private readonly binding: unknown,
    private readonly options: BrowserProviderOptions = {},
  ) {}

  async create(
    account: AccountRecord,
    password: string,
    context: ProviderContext = {},
  ): Promise<Session> {
    if (!this.binding && !this.options.launch) {
      throw new WorseError(
        "provider_unavailable",
        "Browser Rendering binding is not configured",
        503,
      );
    }

    let launch = this.options.launch;
    if (!launch) {
      try {
        const puppeteer = (await import("@cloudflare/puppeteer")) as unknown as PuppeteerModule;
        launch = puppeteer.launch.bind(puppeteer);
      } catch {
        throw new WorseError("provider_unavailable", "Browser Rendering is not available", 503);
      }
    }

    const browser = await launch(this.binding);
    try {
      const page = await browser.newPage();
      await page.goto(context.loginUrl ?? this.options.loginUrl ?? "https://www.linkedin.com/login", {
        waitUntil: "domcontentloaded",
        timeout: 45_000,
      });
      await page.waitForSelector(USERNAME_SELECTOR, { timeout: 20_000 });
      await page.type(USERNAME_SELECTOR, account.email, { delay: 20 });
      await page.type(PASSWORD_SELECTOR, password, { delay: 20 });

      await Promise.all([
        page
          .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 45_000 })
          .catch(() => null),
        page.click(SUBMIT_SELECTOR),
      ]);
      await page.waitForNetworkIdle({ idleTime: 1_000, timeout: 20_000 }).catch(() => null);

      const currentUrl = page.url();
      if (/\/(checkpoint|authwall)\//.test(currentUrl) || /\/login\/?($|\?)/.test(currentUrl)) {
        const text = await page
          .evaluate(() => {
            const doc = (globalThis as { document?: { body?: { innerText?: string } } }).document;
            return (doc?.body?.innerText ?? "").slice(0, 800);
          })
          .catch(() => "");
        if (/incorrect|no es v[áa]lida|no es correcta|wrong password/i.test(text)) {
          throw new WorseError("invalid_credentials", "LinkedIn rejected the credentials", 422);
        }
        throw new WorseError(
          "login_challenge",
          "LinkedIn requires a manual challenge (checkpoint, CAPTCHA, or MFA)",
          422,
        );
      }

      // The auth response sets li_at; wait briefly for the redirect to settle.
      const attempts = this.options.cookiePoll?.attempts ?? 10;
      const intervalMs = this.options.cookiePoll?.intervalMs ?? 1_000;
      let liAt = "";
      let jsessionid = "";
      let bcookie: string | undefined;
      let bscookie: string | undefined;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const cookies = await page.cookies();
        const byName = new Map(cookies.map((cookie) => [cookie.name, cookie.value]));
        liAt = byName.get("li_at") ?? "";
        jsessionid = byName.get("JSESSIONID") ?? "";
        bcookie = byName.get("bcookie") ?? undefined;
        bscookie = byName.get("bscookie") ?? undefined;
        if (liAt && jsessionid) break;
        await sleep(intervalMs);
      }

      if (!liAt || !jsessionid) {
        throw new WorseError("missing_session_cookie", "login completed without li_at", 502);
      }

      const userAgent = account.userAgent ?? context.userAgent ?? this.options.userAgent;
      return {
        id: account.id,
        li_at: liAt,
        jsessionid,
        ...(bcookie ? { bcookie } : {}),
        ...(bscookie ? { bscookie } : {}),
        ...(account.proxy ? { proxy: account.proxy } : {}),
        ...(userAgent ? { user_agent: userAgent } : {}),
      };
    } finally {
      await browser.close().catch(() => undefined);
    }
  }
}
