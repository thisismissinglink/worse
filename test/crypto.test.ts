import { describe, expect, it } from "vitest";
import {
  accountAad,
  decryptSecret,
  encryptSecret,
  importCredentialKey,
} from "../src/crypto";
import { WorseError } from "../src/errors";

const KEY = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");

describe("credential encryption", () => {
  it("round-trips a password with AES-256-GCM", async () => {
    const key = await importCredentialKey(KEY);
    const blob = await encryptSecret(key, "s3cret-password", accountAad("acct_1"));
    expect(blob.startsWith("v1.")).toBe(true);
    expect(blob).not.toContain("s3cret-password");
    expect(await decryptSecret(key, blob, accountAad("acct_1"))).toBe("s3cret-password");
  });

  it("uses a fresh IV for every record", async () => {
    const key = await importCredentialKey(KEY);
    const first = await encryptSecret(key, "same", accountAad("acct_1"));
    const second = await encryptSecret(key, "same", accountAad("acct_1"));
    expect(first).not.toBe(second);
  });

  it("binds ciphertext to the account id", async () => {
    const key = await importCredentialKey(KEY);
    const blob = await encryptSecret(key, "secret", accountAad("acct_1"));
    await expect(decryptSecret(key, blob, accountAad("acct_2"))).rejects.toBeInstanceOf(
      WorseError,
    );
  });

  it("rejects a tampered ciphertext", async () => {
    const key = await importCredentialKey(KEY);
    const blob = await encryptSecret(key, "secret", accountAad("acct_1"));
    const parts = blob.split(".");
    const cipher = Buffer.from(parts[2] ?? "", "base64");
    cipher[0] = (cipher[0] ?? 0) ^ 0xff;
    const tampered = `${parts[0]}.${parts[1]}.${cipher.toString("base64")}`;
    await expect(decryptSecret(key, tampered, accountAad("acct_1"))).rejects.toBeInstanceOf(
      WorseError,
    );
  });

  it("accepts a 64-character hex key and rejects a short key", async () => {
    const hex = "11".repeat(32);
    await expect(importCredentialKey(hex)).resolves.toBeTruthy();
    await expect(importCredentialKey("c2hvcnQ=")).rejects.toBeInstanceOf(WorseError);
  });
});
