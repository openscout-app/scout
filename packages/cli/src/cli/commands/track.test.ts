import { describe, expect, test } from "bun:test";
import { parseDurationMs, parseNpmSpec, parseTrackArgs } from "./track.ts";

describe("scout track CLI parser", () => {
  test("parses durations and npm specs cleanly", () => {
    expect(parseDurationMs("15s")).toBe(15_000);
    expect(parseDurationMs("30m")).toBe(1_800_000);
    expect(parseDurationMs("2h")).toBe(7_200_000);
    expect(parseNpmSpec("@openscout/scout@0.7.4")).toEqual({ package: "@openscout/scout", version: "0.7.4" });
    expect(parseNpmSpec("lodash@4.17.21")).toEqual({ package: "lodash", version: "4.17.21" });
    expect(() => parseDurationMs("15x")).toThrow("Invalid duration");
    expect(() => parseNpmSpec("@openscout/scout")).toThrow("<package@version>");
  });

  test("parses gh-run with runId, wake target, and cadence flags", () => {
    const parsed = parseTrackArgs([
      "gh-run",
      "openscout-app/scout",
      "47689687114",
      "--wake",
      "builder",
      "--wake-on=always",
      "--interval",
      "10s",
      "--timeout=45m",
      "--no-desk",
    ]);
    expect(parsed).toEqual({
      action: "create",
      title: undefined,
      probe: { kind: "gh-run", repo: "openscout-app/scout", runId: 47689687114 },
      callback: { post: true, notifyDesk: false, wakeAgent: "builder", wakeOn: "always" },
      intervalMs: 10_000,
      timeoutMs: 45 * 60_000,
      graceMs: undefined,
    });
  });

  test("parses gh-pr, npm, http, list, show, and cancel subcommands", () => {
    expect(parseTrackArgs(["gh-pr", "openscout-app/scout", "469"])).toMatchObject({
      action: "create",
      probe: { kind: "gh-pr", repo: "openscout-app/scout", pr: 469 },
    });
    expect(parseTrackArgs(["npm", "@openscout/scout@0.7.4"])).toMatchObject({
      action: "create",
      probe: { kind: "npm", package: "@openscout/scout", version: "0.7.4" },
    });
    expect(
      parseTrackArgs(["http", "https://openscout.app/health", "--expect-status", "200", "--expect-contains", "ok"]),
    ).toMatchObject({
      action: "create",
      probe: { kind: "http", url: "https://openscout.app/health", expectStatus: 200, expectBodyContains: "ok" },
    });
    expect(parseTrackArgs(["gh-pr", "org/repo", "1", "--wake", "builder", "--wake-on", "defer"]))
      .toMatchObject({ callback: { wakeAgent: "builder", wakeOn: "defer_success" } });
    expect(() => parseTrackArgs(["gh-pr", "org/repo", "1", "--wake-on", "defer"])).toThrow("requires --wake");
    expect(parseTrackArgs(["list", "--live"])).toEqual({ action: "list", liveOnly: true });
    expect(parseTrackArgs(["show", "tracker-1"])).toEqual({ action: "show", id: "tracker-1" });
    expect(parseTrackArgs(["cancel", "tracker-1"])).toEqual({ action: "cancel", id: "tracker-1" });
  });
});
