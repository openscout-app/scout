import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadLayeredConfig } from "./layered-config.js";
import {
  clearRuntimeLifecycleConfigCache,
  DEFAULT_LIFECYCLE_INACTIVITY_HOURS,
  DEFAULT_LIFECYCLE_RETENTION_DAYS,
  DEFAULT_LIFECYCLE_REVIEW_STALE_DAYS,
  isAgentDormant,
  isAgentOnActiveField,
  isCollaborationDormant,
  isEndpointOnActiveField,
  lifecycleInactivityMs,
  lifecycleReviewStaleMs,
  readStoredRuntimeLifecycleSettings,
  resolveRuntimeLifecycleConfig,
  trueMetadataActivityAt,
  writeStoredRuntimeLifecycleSettings,
} from "./runtime-lifecycle.js";
import { createSettingsService, operatorCliActor } from "./settings-service.js";
import { resetUserConfigCache } from "./user-config.js";

const tempDirs: string[] = [];
const originalHome = process.env.OPENSCOUT_HOME;

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "openscout-lifecycle-test-"));
  tempDirs.push(dir);
  process.env.OPENSCOUT_HOME = dir;
  return dir;
}

afterEach(() => {
  clearRuntimeLifecycleConfigCache();
  resetUserConfigCache();
  if (originalHome === undefined) delete process.env.OPENSCOUT_HOME;
  else process.env.OPENSCOUT_HOME = originalHome;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runtime-lifecycle config", () => {
  test("returns built-in defaults when no settings file exists", () => {
    const home = makeTempHome();
    const config = resolveRuntimeLifecycleConfig({
      env: { OPENSCOUT_HOME: home },
    });
    expect(config).toEqual({
      inactivityHours: DEFAULT_LIFECYCLE_INACTIVITY_HOURS,
      reviewStaleDays: DEFAULT_LIFECYCLE_REVIEW_STALE_DAYS,
      retentionDays: DEFAULT_LIFECYCLE_RETENTION_DAYS,
    });
    expect(lifecycleInactivityMs(config)).toBe(24 * 60 * 60_000);
    expect(lifecycleReviewStaleMs(config)).toBe(7 * 24 * 60 * 60_000);
  });

  test("reads host settings.json and allows env override without clobbering siblings", () => {
    const home = makeTempHome();
    writeStoredRuntimeLifecycleSettings(
      { inactivityHours: 48, reviewStaleDays: 14 },
      { env: { OPENSCOUT_HOME: home } },
    );
    expect(readStoredRuntimeLifecycleSettings({ env: { OPENSCOUT_HOME: home } })).toEqual({
      inactivityHours: 48,
      reviewStaleDays: 14,
    });

    const fromDisk = resolveRuntimeLifecycleConfig({ env: { OPENSCOUT_HOME: home } });
    expect(fromDisk).toEqual({ inactivityHours: 48, reviewStaleDays: 14, retentionDays: 7 });

    const withEnv = resolveRuntimeLifecycleConfig({
      env: { OPENSCOUT_HOME: home, OPENSCOUT_INACTIVITY_HOURS: "12" },
    });
    expect(withEnv).toEqual({ inactivityHours: 12, reviewStaleDays: 14, retentionDays: 7 });
  });

  test("blocks repository .openscout/settings.json from overriding host lifecycle", () => {
    const home = makeTempHome();
    const repo = makeTempHome();
    mkdirSync(join(repo, ".openscout"), { recursive: true });
    writeFileSync(
      join(repo, ".openscout", "settings.json"),
      JSON.stringify({ lifecycle: { inactivityHours: 720 } }),
      "utf8",
    );

    const layered = loadLayeredConfig({
      projectRoot: repo,
      env: { OPENSCOUT_HOME: home },
    });
    expect(layered.effective.lifecycle).toEqual({
      inactivityHours: 24,
      reviewStaleDays: 7,
      retentionDays: 7,
    });
    expect(layered.issues.some((issue) => issue.code === "config.project-disallowed-key" && issue.key === "lifecycle")).toBe(true);
  });

  test("preserves unrelated keys in ~/.openscout/settings.json when writing and clearing lifecycle overrides", () => {
    const home = makeTempHome();
    const settingsPath = join(home, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ defaultHarness: "codex" }, null, 2), "utf8");

    writeStoredRuntimeLifecycleSettings({ inactivityHours: 36 }, { env: { OPENSCOUT_HOME: home } });
    let saved = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(saved).toEqual({ defaultHarness: "codex", lifecycle: { inactivityHours: 36 } });

    writeStoredRuntimeLifecycleSettings({}, { env: { OPENSCOUT_HOME: home } });
    saved = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(saved).toEqual({ defaultHarness: "codex" });
  });

  test("bridges lifecycle settings through SettingsService with operator/agent risk gating", async () => {
    const home = makeTempHome();
    process.env.OPENSCOUT_HOME = home;
    const service = createSettingsService();

    const initial = service.get("lifecycle.inactivity-hours");
    expect(initial.owner).toEqual({
      store: "global-settings",
      path: "~/.openscout/settings.json",
      key: "lifecycle.inactivityHours",
    });
    expect(initial.isSet).toBe(false);
    expect(initial.display).toBe("24 (default)");

    // Agents need approval for host lifecycle changes.
    const agentAttempt = await service.set("lifecycle.inactivity-hours", 72, {
      actor: { authority: "agent", id: "worker.test" },
    });
    expect(agentAttempt.status).toBe("needs-approval");
    expect(agentAttempt.needsApproval).toEqual(["lifecycle.inactivity-hours"]);

    // Operator applies directly and writes ~/.openscout/settings.json (not user.json).
    const applied = await service.set("lifecycle.inactivity-hours", 72, {
      actor: operatorCliActor(),
    });
    expect(applied.status).toBe("applied");
    expect(service.get("lifecycle.inactivity-hours").value).toBe(72);
    expect(resolveRuntimeLifecycleConfig({ env: { OPENSCOUT_HOME: home } }).inactivityHours).toBe(72);

    // Unsetting reverts cleanly to default.
    const unset = await service.unset("lifecycle.inactivity-hours", { actor: operatorCliActor() });
    expect(unset.status).toBe("applied");
    expect(service.get("lifecycle.inactivity-hours").value).toBeNull();
  });
});

describe("runtime-lifecycle predicates", () => {
  test("distinguishes active-field, dormant, and retired/stale agents", () => {
    expect(isAgentOnActiveField({ metadata: {} })).toBe(true);
    expect(isAgentDormant({ metadata: {} })).toBe(false);

    expect(isAgentOnActiveField({ metadata: { inactiveAt: 1000 } })).toBe(false);
    expect(isAgentDormant({ metadata: { inactiveAt: 1000 } })).toBe(true);

    expect(isAgentOnActiveField({ metadata: { retiredFromFleet: true } })).toBe(false);
    expect(isAgentDormant({ metadata: { retiredFromFleet: true, inactiveAt: 1000 } })).toBe(false);

    expect(isAgentOnActiveField({ metadata: { staleLocalRegistration: true } })).toBe(false);
    expect(isAgentOnActiveField({ metadata: { archivedAt: 1000 } })).toBe(false);
  });

  test("distinguishes active-field endpoints and dormant collaboration records", () => {
    expect(isEndpointOnActiveField({ state: "offline", metadata: { sleepReason: "idle_worker" } })).toBe(true);
    expect(isEndpointOnActiveField({ state: "stopped", metadata: {} })).toBe(false);
    expect(isEndpointOnActiveField({ state: "offline", metadata: { inactiveAt: 1000 } })).toBe(false);
    expect(isCollaborationDormant({ metadata: { dormantAt: 1000 } })).toBe(true);
    expect(isCollaborationDormant({ metadata: {} })).toBe(false);
  });

  test("trueMetadataActivityAt ignores housekeeping timestamps", () => {
    const now = 1_750_000_000_000;
    expect(trueMetadataActivityAt({
      lastCompletedAt: now - 30 * 60 * 60_000,
      sleptAt: now - 10_000,
      lastFailedAt: now - 5_000,
      updatedAt: now - 1_000,
      retiredAt: now - 1_000,
      staleAt: now - 1_000,
      inactiveAt: now - 1_000,
      lastEnsuredAt: now - 1_000,
    }, { now })).toBe(now - 30 * 60 * 60_000);
  });
});
