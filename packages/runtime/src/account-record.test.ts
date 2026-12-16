import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CLEARED_LOCAL_ACCOUNT_HOST,
  LOCAL_ACCOUNT_RECORD_SCHEMA,
  clearLocalAccountRecord,
  emptyLocalAccountRecord,
  isLocalAccountRecordDisconnected,
  legacyLocalAccountRecordPath,
  localAccountRecordPath,
  patchLocalAccountRecord,
  readLocalAccountRecord,
  writeLocalAccountRecord,
  type LocalAccountRecord,
} from "./account-record.ts";

let root: string;
let support: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scout-account-record-"));
  support = join(root, "support");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const at = (iso: string) => () => new Date(iso);

function writeLegacy(value: unknown): void {
  mkdirSync(join(support, "web"), { recursive: true });
  writeFileSync(legacyLocalAccountRecordPath(support), typeof value === "string" ? value : JSON.stringify(value));
}

function onDisk(): Record<string, unknown> {
  return JSON.parse(readFileSync(localAccountRecordPath(support), "utf8")) as Record<string, unknown>;
}

const full: LocalAccountRecord = {
  schema: LOCAL_ACCOUNT_RECORD_SCHEMA,
  updatedAt: "2026-12-01T00:00:00.000Z",
  login: "arach",
  plan: "Pro",
  checkedAt: "2026-12-01T00:00:00.000Z",
  accountKey: { present: true, where: "macOS Keychain (OPENSCOUT_DIST_KEY)", label: "Scout on mini" },
  host: { enrolled: true, node: "mini", relayUrl: "https://relay.example.invalid", credentialId: "cred-1" },
  desktop: { connected: true, computerId: "computer-1", label: "Scout Desktop on mini" },
};

describe("local account record paths", () => {
  test("account.json sits at the top of the support directory; the legacy cache under web/", () => {
    expect(localAccountRecordPath("/support")).toBe(join("/support", "account.json"));
    expect(legacyLocalAccountRecordPath("/support")).toBe(join("/support", "web", "account.json"));
  });
});

describe("readLocalAccountRecord", () => {
  test("returns null when neither file exists", () => {
    expect(readLocalAccountRecord(support)).toBeNull();
  });

  test("reads back what was written", () => {
    writeLocalAccountRecord(support, full);
    expect(readLocalAccountRecord(support)).toEqual(full);
  });

  test("falls back read-only to the legacy web/account.json login and plan", () => {
    writeLegacy({ login: "arach", plan: "Solo", checkedAt: "2026-11-30T12:00:00.000Z" });
    const record = readLocalAccountRecord(support);
    expect(record).toEqual({
      ...emptyLocalAccountRecord(new Date(0)),
      updatedAt: "2026-11-30T12:00:00.000Z",
      login: "arach",
      plan: "Solo",
      checkedAt: "2026-11-30T12:00:00.000Z",
    });
    // The legacy cache can't say a key is saved, so the record claims none.
    expect(record!.accountKey.present).toBe(false);
    // Reading never creates account.json.
    expect(existsSync(localAccountRecordPath(support))).toBe(false);
  });

  test("account.json wins over the legacy cache", () => {
    writeLegacy({ login: "someone-else", plan: "Solo", checkedAt: "2026-11-30T12:00:00.000Z" });
    writeLocalAccountRecord(support, full);
    expect(readLocalAccountRecord(support)!.login).toBe("arach");
  });

  test("an unreadable or foreign account.json falls back to the legacy cache, else null", () => {
    mkdirSync(support, { recursive: true });
    writeFileSync(localAccountRecordPath(support), "not json");
    expect(readLocalAccountRecord(support)).toBeNull();
    writeFileSync(localAccountRecordPath(support), JSON.stringify({ ...full, schema: "scout.local.account/v9" }));
    expect(readLocalAccountRecord(support)).toBeNull();
    writeLegacy({ login: "arach", plan: "Pro", checkedAt: "2026-11-30T12:00:00.000Z" });
    expect(readLocalAccountRecord(support)!.plan).toBe("Pro");
  });

  test("ignores wrong types and unknown plans instead of failing", () => {
    mkdirSync(support, { recursive: true });
    writeFileSync(localAccountRecordPath(support), JSON.stringify({
      schema: LOCAL_ACCOUNT_RECORD_SCHEMA,
      login: 42,
      plan: "Enterprise",
      accountKey: { present: "yes", where: ["x"] },
      host: "enrolled",
      desktop: null,
    }));
    const record = readLocalAccountRecord(support)!;
    expect(record.login).toBeNull();
    expect(record.plan).toBeNull();
    expect(record.accountKey).toEqual({ present: false, where: null, label: null });
    expect(record.host).toEqual(CLEARED_LOCAL_ACCOUNT_HOST);
    expect(record.desktop.connected).toBe(false);
  });

  test("a legacy cache with a bad plan or no login still reads cleanly", () => {
    writeLegacy({ login: "", plan: "Team" });
    expect(readLocalAccountRecord(support)).toMatchObject({ login: null, plan: null, checkedAt: null });
  });
});

describe("writeLocalAccountRecord", () => {
  test("writes mode 0600 in a 0700 directory and leaves no temp file", () => {
    writeLocalAccountRecord(support, full);
    expect(statSync(localAccountRecordPath(support)).mode & 0o777).toBe(0o600);
    expect(statSync(support).mode & 0o777).toBe(0o700);
    expect(readdirSync(support)).toEqual(["account.json"]);
    expect(onDisk().schema).toBe(LOCAL_ACCOUNT_RECORD_SCHEMA);
  });

  test("replaces an existing file whole and keeps 0600", () => {
    writeLocalAccountRecord(support, full);
    writeLocalAccountRecord(support, { ...full, login: "other" });
    expect(onDisk().login).toBe("other");
    expect(statSync(localAccountRecordPath(support)).mode & 0o777).toBe(0o600);
    expect(readdirSync(support)).toEqual(["account.json"]);
  });

  test("never stores a download key or host credential, even when handed one", () => {
    writeLocalAccountRecord(support, {
      ...full,
      login: "osdist_leaked0123",
      accountKey: { present: true, where: "osdist_leaked0123", label: "osbr_leaked" },
      host: { ...full.host, credentialId: `osbr_${"f".repeat(64)}` },
    });
    const text = readFileSync(localAccountRecordPath(support), "utf8");
    expect(text).not.toContain("osdist_");
    expect(text).not.toContain("osbr_");
    expect(onDisk()).toMatchObject({ login: null, accountKey: { present: true, where: null, label: null } });
  });
});

describe("patchLocalAccountRecord", () => {
  test("creates the record from nothing with only the named fields set", () => {
    const record = patchLocalAccountRecord(
      support,
      { login: "arach", accountKey: { present: true, where: "file", label: "Scout CLI on mini" } },
      { now: at("2026-12-16T10:00:00.000Z") },
    );
    expect(record).toEqual({
      ...emptyLocalAccountRecord(new Date("2026-12-16T10:00:00.000Z")),
      login: "arach",
      accountKey: { present: true, where: "file", label: "Scout CLI on mini" },
    });
    expect(readLocalAccountRecord(support)).toEqual(record);
    expect(statSync(localAccountRecordPath(support)).mode & 0o777).toBe(0o600);
  });

  test("never clobbers sibling sections or fields", () => {
    writeLocalAccountRecord(support, full);
    patchLocalAccountRecord(support, { host: { ...CLEARED_LOCAL_ACCOUNT_HOST } });
    let record = readLocalAccountRecord(support)!;
    expect(record.host).toEqual(CLEARED_LOCAL_ACCOUNT_HOST);
    expect(record.accountKey).toEqual(full.accountKey);
    expect(record.desktop).toEqual(full.desktop);
    expect(record).toMatchObject({ login: "arach", plan: "Pro", checkedAt: full.checkedAt });

    // Inside a section only the named fields change.
    patchLocalAccountRecord(support, { accountKey: { label: "renamed" } });
    record = readLocalAccountRecord(support)!;
    expect(record.accountKey).toEqual({ ...full.accountKey, label: "renamed" });

    patchLocalAccountRecord(support, { desktop: { connected: false } });
    record = readLocalAccountRecord(support)!;
    expect(record.desktop).toEqual({ ...full.desktop, connected: false });
    expect(record.accountKey.label).toBe("renamed");
  });

  test("moves a legacy login and plan into account.json on the first write, leaving the legacy file", () => {
    writeLegacy({ login: "arach", plan: "Pro", checkedAt: "2026-11-30T12:00:00.000Z" });
    patchLocalAccountRecord(support, { accountKey: { present: true, where: "file", label: null } });
    expect(onDisk()).toMatchObject({ login: "arach", plan: "Pro", checkedAt: "2026-11-30T12:00:00.000Z", accountKey: { present: true } });
    expect(existsSync(legacyLocalAccountRecordPath(support))).toBe(true);
  });

  test("a different login drops the old account's plan; the same login keeps it", () => {
    writeLocalAccountRecord(support, full);
    expect(patchLocalAccountRecord(support, { login: "arach" })).toMatchObject({ plan: "Pro", checkedAt: full.checkedAt });
    expect(patchLocalAccountRecord(support, { login: "someone-else" })).toMatchObject({ login: "someone-else", plan: null, checkedAt: null });
    expect(patchLocalAccountRecord(support, { login: "third", plan: "Solo", checkedAt: "2026-12-16T00:00:00.000Z" }))
      .toMatchObject({ login: "third", plan: "Solo", checkedAt: "2026-12-16T00:00:00.000Z" });
  });

  test("an unknown plan becomes null rather than being stored", () => {
    const record = patchLocalAccountRecord(support, { plan: "Enterprise" as never });
    expect(record.plan).toBeNull();
  });

  test("a patch that changes nothing leaves the file untouched", () => {
    writeLocalAccountRecord(support, full);
    const before = readFileSync(localAccountRecordPath(support), "utf8");
    const record = patchLocalAccountRecord(support, { login: "arach", host: { enrolled: true } }, { now: at("2027-01-01T00:00:00.000Z") });
    expect(record.updatedAt).toBe(full.updatedAt);
    expect(readFileSync(localAccountRecordPath(support), "utf8")).toBe(before);
  });

  test("a changing patch stamps updatedAt", () => {
    writeLocalAccountRecord(support, full);
    const record = patchLocalAccountRecord(support, { login: "arach", plan: "Solo" }, { now: at("2027-01-01T00:00:00.000Z") });
    expect(record.updatedAt).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("clearLocalAccountRecord", () => {
  test("removes account.json and the legacy cache; clearing twice is fine", () => {
    writeLocalAccountRecord(support, full);
    writeLegacy({ login: "arach", plan: "Pro", checkedAt: "2026-11-30T12:00:00.000Z" });
    clearLocalAccountRecord(support);
    expect(existsSync(localAccountRecordPath(support))).toBe(false);
    expect(existsSync(legacyLocalAccountRecordPath(support))).toBe(false);
    expect(readLocalAccountRecord(support)).toBeNull();
    clearLocalAccountRecord(support);
  });
});

describe("isLocalAccountRecordDisconnected", () => {
  test("true only when no key, no host enrollment and no desktop connection remain", () => {
    expect(isLocalAccountRecordDisconnected(emptyLocalAccountRecord())).toBe(true);
    expect(isLocalAccountRecordDisconnected(full)).toBe(false);
    const empty = emptyLocalAccountRecord();
    expect(isLocalAccountRecordDisconnected({ ...empty, accountKey: { ...empty.accountKey, present: true } })).toBe(false);
    expect(isLocalAccountRecordDisconnected({ ...empty, host: { ...empty.host, enrolled: true } })).toBe(false);
    expect(isLocalAccountRecordDisconnected({ ...empty, desktop: { ...empty.desktop, connected: true } })).toBe(false);
  });
});
