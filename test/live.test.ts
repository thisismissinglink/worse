import { describe, expect, it } from "vitest";
import { validateLinkedInSession } from "../src/linkedin/validate";

/**
 * Opt-in integration test against the live LinkedIn endpoint.
 *
 *   WORSE_LIVE_LI_AT=... WORSE_LIVE_JSESSIONID=... \
 *   WORSE_LIVE_BCOOKIE=... WORSE_LIVE_BSCOOKIE=... \
 *   npm test -- test/live.test.ts
 *
 * Values are read from the environment so no cookie is ever committed.
 */
const enabled =
  process.env.WORSE_LIVE === "1" &&
  !!process.env.WORSE_LIVE_LI_AT &&
  !!process.env.WORSE_LIVE_JSESSIONID;

describe.skipIf(!enabled)("live LinkedIn session", () => {
  it(
    "accepts a real cookie pair against /voyager/api/me",
    async () => {
      const result = await validateLinkedInSession({
        id: "acct_live",
        li_at: process.env.WORSE_LIVE_LI_AT ?? "",
        jsessionid: process.env.WORSE_LIVE_JSESSIONID ?? "",
        ...(process.env.WORSE_LIVE_BCOOKIE ? { bcookie: process.env.WORSE_LIVE_BCOOKIE } : {}),
        ...(process.env.WORSE_LIVE_BSCOOKIE ? { bscookie: process.env.WORSE_LIVE_BSCOOKIE } : {}),
      });
      expect(result).toMatchObject({ valid: true });
      expect(result.memberId).toBeTruthy();
    },
    30_000,
  );
});
