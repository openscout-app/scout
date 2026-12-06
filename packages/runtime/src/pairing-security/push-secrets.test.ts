import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deletePushSecret, loadPushSecret, PUSH_SECRETS_FILE, savePushSecret } from "./push-secrets.js";

describe("post-quantum push secrets", () => {
  test("the latest secret per phone is kept owner-only next to the pairing identity", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "scout-push-secrets-")), "pairing");
    const phone = "ab".repeat(32), other = "cd".repeat(32);
    expect(loadPushSecret(phone, dir)).toBeNull();
    const first = randomBytes(32), second = randomBytes(32), third = randomBytes(32);
    savePushSecret(phone, first, dir);
    savePushSecret(other, second, dir);
    savePushSecret(phone.toUpperCase(), third, dir);
    expect(Buffer.from(loadPushSecret(phone, dir)!)).toEqual(third);
    expect(Buffer.from(loadPushSecret(other, dir)!)).toEqual(second);
    expect(statSync(join(dir, PUSH_SECRETS_FILE)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, PUSH_SECRETS_FILE), "utf8")).version).toBe(1);
  });

  test("malformed keys and secrets are refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-push-secrets-"));
    expect(() => savePushSecret("not-a-key", randomBytes(32), dir)).toThrow();
    expect(() => savePushSecret("ab".repeat(32), randomBytes(16), dir)).toThrow();
    expect(loadPushSecret("not-a-key", dir)).toBeNull();
  });

  test("deleting a revoked phone's secret removes only that entry and preserves others", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "scout-push-secrets-")), "pairing");
    const phone = "ab".repeat(32), other = "cd".repeat(32);
    const first = randomBytes(32), second = randomBytes(32);
    savePushSecret(phone, first, dir);
    savePushSecret(other, second, dir);
    expect(deletePushSecret(phone.toUpperCase(), dir)).toBe(true);
    expect(loadPushSecret(phone, dir)).toBeNull();
    expect(Buffer.from(loadPushSecret(other, dir)!)).toEqual(second);
    expect(deletePushSecret(phone, dir)).toBe(false);
    expect(deletePushSecret("not-a-key", dir)).toBe(false);
  });
});
