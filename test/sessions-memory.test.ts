import { describe, expect, it } from "vitest";
import { MemorySessionStore } from "../src/sessions/memory";
import type { Session } from "../src/sessions/types";

const session = (overrides: Partial<Session> = {}): Session => ({
  id: "acct-01",
  li_at: "li-at-1",
  jsessionid: "ajax:1",
  ...overrides,
});

describe("versioned session store semantics", () => {
  it("inserts a first version and keeps it on an identical import", async () => {
    let now = new Date("2026-12-02T00:00:00Z");
    const store = new MemorySessionStore(() => now);
    expect(await store.publish([session()])).toEqual({ kept: 0, rotated: 0, inserted: 1 });

    now = new Date("2026-12-02T01:00:00Z");
    expect(await store.publish([session()])).toEqual({ kept: 1, rotated: 0, inserted: 0 });

    const active = await store.list(true);
    expect(active).toHaveLength(1);
    expect(active[0]?.last_seen_at).toBe("2026-12-02T01:00:00.000Z");
  });

  it("rotates a changed payload and invalidates the old version", async () => {
    const store = new MemorySessionStore();
    await store.publish([session()]);
    expect(await store.publish([session({ li_at: "li-at-2" })])).toEqual({
      kept: 0,
      rotated: 1,
      inserted: 1,
    });
    expect(await store.list(true)).toHaveLength(1);
    expect(await store.list(false)).toHaveLength(1);
  });

  it("carries a manual disable into the next version", async () => {
    const store = new MemorySessionStore();
    await store.publish([session()]);
    await store.setValid("acct-01", false);
    await store.publish([session({ li_at: "li-at-2" })]);
    expect(await store.list(true)).toHaveLength(0);
    const disabled = await store.list(false);
    expect(disabled).toHaveLength(2);
  });

  it("re-enables only the latest version", async () => {
    const store = new MemorySessionStore();
    await store.publish([session()]);
    await store.publish([session({ li_at: "li-at-2" })]);
    await store.setValid("acct-01", false);
    await store.setValid("acct-01", true);
    const active = await store.list(true);
    expect(active).toHaveLength(1);
    expect(store.latestPayload("acct-01")).toContain("li-at-2");
  });

  it("rejects empty and invalid batches", async () => {
    const store = new MemorySessionStore();
    await expect(store.publish([])).rejects.toThrow();
    await expect(store.publish([session({ li_at: "" })])).rejects.toThrow();
  });
});
