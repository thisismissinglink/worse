import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import { PostgresSessionStore } from "../src/sessions/sql";
import type { Session } from "../src/sessions/types";
import { PgliteSqlClient } from "./pglite-client";

const session = (overrides: Partial<Session> = {}): Session => ({
  id: "acct-01",
  li_at: "li-at-1",
  jsessionid: "ajax:1",
  bcookie: '"v=2&abc"',
  ...overrides,
});

describe("Postgres session store (PGlite)", () => {
  let client: PgliteSqlClient;
  let store: PostgresSessionStore;

  beforeEach(async () => {
    const db = new PGlite();
    client = new PgliteSqlClient(db);
    store = new PostgresSessionStore(client);
    await store.migrate();
  });

  it("inserts, keeps identical payloads, and rotates changes", async () => {
    expect(await store.publish([session()])).toEqual({ kept: 0, rotated: 0, inserted: 1 });
    expect(await store.publish([session()])).toEqual({ kept: 1, rotated: 0, inserted: 0 });
    expect(await store.publish([session({ li_at: "li-at-2" })])).toEqual({
      kept: 0,
      rotated: 1,
      inserted: 1,
    });

    const active = await store.list(true);
    expect(active).toHaveLength(1);
    expect(active[0]?.session_id).toBe("acct-01");
    expect(Object.keys(active[0] ?? {})).not.toContain("payload");

    const invalid = await store.list(false);
    expect(invalid).toHaveLength(1);
  });

  it("carries a manual disable into the next version", async () => {
    await store.publish([session()]);
    await store.setValid("acct-01", false);
    await store.publish([session({ li_at: "li-at-2" })]);
    expect(await store.list(true)).toHaveLength(0);
    expect(await store.list(false)).toHaveLength(2);
  });

  it("re-enables only the latest version", async () => {
    await store.publish([session()]);
    await store.publish([session({ li_at: "li-at-2" })]);
    await store.setValid("acct-01", false);
    await store.setValid("acct-01", true);
    const active = await store.list(true);
    expect(active).toHaveLength(1);
    expect(active[0]?.version_id).toBeGreaterThan(0);
  });

  it("keeps one valid version per session under concurrent-looking rotations", async () => {
    await store.publish([session()]);
    await store.publish([session({ li_at: "li-at-2" })]);
    await store.publish([session({ li_at: "li-at-3" })]);
    const active = await store.list(true);
    expect(active).toHaveLength(1);
    expect(await store.list(false)).toHaveLength(2);
  });

  it("rejects a missing session on setValid", async () => {
    await expect(store.setValid("nope", true)).rejects.toMatchObject({
      code: "session_not_found",
    });
  });
});
