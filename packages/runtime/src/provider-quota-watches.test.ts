import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ProviderPoolObservation, ProviderQuotaWatchCallbackPayload } from "@openscout/protocol";
import {
  cancelQuotaWatch,
  evaluateStoredQuotaWatches,
  listQuotaWatches,
  registerQuotaWatch,
} from "./provider-quota-watches.js";

const NOW = Date.UTC(2026, 11, 11, 18, 0, 0);
const tempDirs: string[] = [];

function makeStoreFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-quota-watches-"));
  tempDirs.push(dir);
  return join(dir, "watches.json");
}

function makePool(remainingPercent: number, overrides: Partial<ProviderPoolObservation> = {}): ProviderPoolObservation {
  return {
    poolId: "claude:acct-1",
    providerId: "claude",
    routingProviderId: "claude",
    label: "Claude",
    plan: "Max",
    accountId: "acct-1",
    endpointId: null,
    harness: "claude",
    windows: [{
      label: "5h",
      usedPercent: 100 - remainingPercent,
      percentRemaining: remainingPercent,
      resetAt: NOW + 3 * 3600_000,
      resetIn: "3h",
      windowMs: 5 * 3600_000,
      freshness: { ageMs: 30_000, label: "30s ago" },
    }],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("provider quota watch store", () => {
  test("registers an active watch and fires once when a later reading crosses threshold", async () => {
    const filePath = makeStoreFile();
    const notifications: ProviderQuotaWatchCallbackPayload[] = [];

    const registered = await registerQuotaWatch({
      ownerSessionId: "sess-1",
      pool: makePool(42),
      remainingBelow: 25,
      note: "Stop broad exploration and wrap up",
      now: NOW,
      filePath,
      onFire: (event) => { notifications.push(event); },
    });

    expect(registered.immediateBreach).toBeNull();
    expect(registered.watch.status).toBe("active");
    expect(listQuotaWatches({ filePath, ownerSessionId: "sess-1", activeOnly: true, now: NOW })).toHaveLength(1);

    const firstEval = await evaluateStoredQuotaWatches({
      pools: [makePool(18)],
      now: NOW + 60_000,
      filePath,
      onFire: (event) => { notifications.push(event); },
    });
    expect(firstEval.fired).toHaveLength(1);
    expect(firstEval.fired[0]?.quotedNote).toBe("Stop broad exploration and wrap up");
    expect(firstEval.fired[0]?.origin).toBe("agent_quota_watch");
    expect(firstEval.active).toHaveLength(0);
    expect(notifications).toHaveLength(1);

    // Re-evaluating against another breached reading does not fire twice.
    const secondEval = await evaluateStoredQuotaWatches({
      pools: [makePool(12)],
      now: NOW + 120_000,
      filePath,
      onFire: (event) => { notifications.push(event); },
    });
    expect(secondEval.fired).toHaveLength(0);
    expect(notifications).toHaveLength(1);
  });

  test("triggers immediate breach on registration if pool is already below threshold", async () => {
    const filePath = makeStoreFile();
    const notifications: ProviderQuotaWatchCallbackPayload[] = [];

    const registered = await registerQuotaWatch({
      ownerSessionId: "sess-2",
      pool: makePool(14),
      remainingBelow: 20,
      note: "Delegate heavy reviews to Codex",
      now: NOW,
      filePath,
      onFire: (event) => { notifications.push(event); },
    });

    expect(registered.watch.status).toBe("fired");
    expect(registered.immediateBreach?.observedRemainingPercent).toBe(14);
    expect(notifications).toHaveLength(1);
    expect(listQuotaWatches({ filePath, ownerSessionId: "sess-2", activeOnly: true, now: NOW })).toHaveLength(0);
  });

  test("enforces session ownership on cancellation and suspends on account mismatch", async () => {
    const filePath = makeStoreFile();
    const registered = await registerQuotaWatch({
      ownerSessionId: "sess-owner",
      pool: makePool(50),
      remainingBelow: 20,
      note: "Switch to surgical mode",
      now: NOW,
      filePath,
    });

    const denied = cancelQuotaWatch({ id: registered.watch.id, ownerSessionId: "sess-other", filePath });
    expect(denied.cancelled).toBe(false);

    const suspended = await evaluateStoredQuotaWatches({
      pools: [makePool(10, { accountId: "acct-different" })],
      now: NOW + 60_000,
      filePath,
    });
    expect(suspended.fired).toHaveLength(0);
    expect(suspended.active).toHaveLength(0);
    const all = listQuotaWatches({ filePath, now: NOW + 60_000 });
    expect(all[0]?.status).toBe("suspended");
  });

  test("cancels an active watch cleanly", async () => {
    const filePath = makeStoreFile();
    const registered = await registerQuotaWatch({
      ownerSessionId: "sess-3",
      pool: makePool(65),
      remainingBelow: 30,
      note: "Keep it brief",
      now: NOW,
      filePath,
    });

    const cancelled = cancelQuotaWatch({ id: registered.watch.id, ownerSessionId: "sess-3", filePath });
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.watch?.status).toBe("cancelled");
  });
});

test("recovery needs every watched window fresh on the original account and fires once", async () => {
  const filePath = makeStoreFile();
  const pool = (weekly: number, ageMs = 1000) => makePool(80, {
    windows: [...makePool(80).windows, { ...makePool(weekly).windows[0]!, label: "weekly", freshness: { ageMs, label: "sample" } }],
  });
  const watch = await registerQuotaWatch({ ownerSessionId: "self", pool: pool(0), remainingAtLeast: 20,
    note: "Check the held run", now: NOW, filePath });
  expect(watch.watch.status).toBe("active");
  expect(listQuotaWatches({ filePath, ownerSessionId: null })).toEqual([]);
  expect(cancelQuotaWatch({ filePath, ownerSessionId: null, id: watch.watch.id }).cancelled).toBe(false);
  expect((await evaluateStoredQuotaWatches({ filePath, pools: [pool(80)], ownerSessionId: null, now: NOW + 60_000 })).fired).toEqual([]);
  const read = (p: ProviderPoolObservation) => evaluateStoredQuotaWatches({ filePath, pools: [p], now: NOW + 60_000 });
  for (const partial of [makePool(80), pool(19), pool(80, 86_400_000), { ...pool(80), accountId: null }]) {
    expect((await read(partial)).fired).toHaveLength(0);
  }
  expect((await read(pool(20))).fired).toMatchObject([{ thresholdRemainingAtLeast: 20, bindingWindow: "weekly" }]);
  expect((await read(pool(30))).fired).toHaveLength(0);
});
