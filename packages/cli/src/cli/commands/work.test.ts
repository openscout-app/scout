import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DESIGN_SWEEP_WORK_LIFECYCLE,
  WORK_LIFECYCLE_SCHEMA,
  type WorkLifecycle,
} from "@openscout/protocol";

import { createScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { parseWorkCommandArgs, runWorkCommand } from "./work.ts";

function captureContext(cwd: string, supportDir: string, outputMode: "plain" | "json" = "json") {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const context = createScoutCommandContext({
    cwd,
    outputMode,
    env: {
      ...process.env,
      OPENSCOUT_SUPPORT_DIRECTORY: supportDir,
      OPENSCOUT_CONTROL_HOME: join(supportDir, "control-plane"),
    },
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
  });
  return { context, stdout, stderr };
}

describe("scout work lifecycle CLI", () => {
  test("parses list and put subcommands with flags", () => {
    expect(parseWorkCommandArgs(["--help"])).toBeNull();
    expect(parseWorkCommandArgs(["lifecycle", "list", "--local"])).toEqual({ action: "list", local: true });
    expect(parseWorkCommandArgs(["lifecycle", "put", "custom.json", "--dry-run", "--local"])).toEqual({
      action: "put",
      filePath: "custom.json",
      dryRun: true,
      local: true,
    });
    expect(() => parseWorkCommandArgs(["lifecycle", "put"])).toThrow(ScoutCliError);
    expect(() => parseWorkCommandArgs(["unknown"])).toThrow(ScoutCliError);
  });

  test("lists built-in presets, dry-runs shadow rules without writing, and installs versioned lifecycles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-work-cli-"));
    const supportDir = join(dir, "support");
    try {
      // 1. List built-ins locally.
      const listRun = captureContext(dir, supportDir, "json");
      await runWorkCommand(listRun.context, ["lifecycle", "list", "--local"]);
      const listed = JSON.parse(listRun.stdout.join("")) as {
        source: string;
        lifecycles: Array<{ lifecycle: { id: string; version: number }; builtIn: boolean; hash: string }>;
      };
      expect(listed.source).toBe("local");
      expect(listed.lifecycles.map((entry) => entry.lifecycle.id)).toEqual([
        "scout.default",
        "scout.design-sweep",
        "scout.dev-review",
      ]);

      // 2. Write a custom lifecycle with a shadow rule and dry-run it.
      const customV1: WorkLifecycle = {
        ...DESIGN_SWEEP_WORK_LIFECYCLE,
        id: "team.design-audit",
        name: "Team Design Audit",
        version: 1,
        stations: DESIGN_SWEEP_WORK_LIFECYCLE.stations.map((station) =>
          station.id === "review"
            ? {
              ...station,
              rules: [
                ...(station.rules ?? []),
                {
                  id: "shadow-note-check",
                  check: { kind: "has_note" },
                  effect: "hold",
                  message: "Shadow advisory for review note.",
                  shadow: true,
                },
              ],
            }
            : station,
        ),
      };
      const fileV1 = join(dir, "team-audit-v1.json");
      writeFileSync(fileV1, JSON.stringify(customV1, null, 2));

      const dryRun = captureContext(dir, supportDir, "json");
      await runWorkCommand(dryRun.context, ["lifecycle", "put", fileV1, "--dry-run", "--local"]);
      const dryPayload = JSON.parse(dryRun.stdout.join("")) as {
        dryRun: boolean;
        valid: boolean;
        shadowRules: number;
        hash: string;
      };
      expect(dryPayload.dryRun).toBe(true);
      expect(dryPayload.valid).toBe(true);
      expect(dryPayload.shadowRules).toBe(1);
      expect(dryPayload.hash).toMatch(/^[0-9a-f]{8,}$/);

      // Dry-run must not have saved the custom lifecycle.
      const listAfterDry = captureContext(dir, supportDir, "json");
      await runWorkCommand(listAfterDry.context, ["lifecycle", "list", "--local"]);
      const idsAfterDry = (JSON.parse(listAfterDry.stdout.join("")) as { lifecycles: Array<{ lifecycle: { id: string } }> })
        .lifecycles.map((entry) => entry.lifecycle.id);
      expect(idsAfterDry).not.toContain("team.design-audit");

      // 3. Save version 1 locally.
      const saveV1 = captureContext(dir, supportDir, "json");
      await runWorkCommand(saveV1.context, ["lifecycle", "put", fileV1, "--local"]);
      const savedV1 = JSON.parse(saveV1.stdout.join("")) as {
        source: string;
        shadowRules: number;
        lifecycle: { id: string; version: number };
      };
      expect(savedV1.source).toBe("local");
      expect(savedV1.shadowRules).toBe(1);
      expect(savedV1.lifecycle).toMatchObject({ id: "team.design-audit", version: 1 });

      // 4. Changing content without bumping version fails cleanly.
      const conflictingV1: WorkLifecycle = { ...customV1, name: "Changed Without Version Bump" };
      const conflictFile = join(dir, "team-audit-conflict.json");
      writeFileSync(conflictFile, JSON.stringify(conflictingV1, null, 2));
      const conflictRun = captureContext(dir, supportDir, "json");
      await expect(
        runWorkCommand(conflictRun.context, ["lifecycle", "put", conflictFile, "--local"]),
      ).rejects.toThrow(/save a higher version/);

      // 5. Bumping to version 2 succeeds.
      const customV2: WorkLifecycle = { ...conflictingV1, version: 2 };
      const fileV2 = join(dir, "team-audit-v2.json");
      writeFileSync(fileV2, JSON.stringify(customV2, null, 2));
      const saveV2 = captureContext(dir, supportDir, "json");
      await runWorkCommand(saveV2.context, ["lifecycle", "put", fileV2, "--local"]);
      const savedV2 = JSON.parse(saveV2.stdout.join("")) as { lifecycle: { id: string; version: number } };
      expect(savedV2.lifecycle).toMatchObject({ id: "team.design-audit", version: 2 });

      // 6. Invalid lifecycle (unbounded stepped cycle without maxRounds) is rejected before write.
      const invalidDoc: WorkLifecycle = {
        schema: WORK_LIFECYCLE_SCHEMA,
        id: "team.broken",
        name: "Broken",
        version: 1,
        stations: [
          {
            id: "authoring",
            name: "Authoring",
            state: "working",
            primary: true,
            steps: [{ id: "author", kind: "agent_turn" }],
          },
          { id: "review", name: "Review", state: "review", primary: true },
          { id: "done", name: "Done", state: "done", primary: true },
        ],
        transitions: [
          { from: "authoring", to: "review" },
          { from: "review", to: "authoring" },
          { from: "review", to: "done" },
        ],
      };
      const invalidFile = join(dir, "invalid.json");
      writeFileSync(invalidFile, JSON.stringify(invalidDoc, null, 2));
      const invalidRun = captureContext(dir, supportDir, "json");
      await expect(
        runWorkCommand(invalidRun.context, ["lifecycle", "put", invalidFile, "--local"]),
      ).rejects.toThrow(/maxRounds/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scout work sweep CLI", () => {
  test("parses sweep list, status, start, approve, and revision subcommands", () => {
    expect(parseWorkCommandArgs(["sweep", "--help"])).toBeNull();
    expect(parseWorkCommandArgs(["sweep", "list", "--connection", "local", "--state=active"])).toEqual({
      action: "sweep_list",
      connectionId: "local",
      state: "active",
    });
    expect(parseWorkCommandArgs(["sweep", "status", "sweep-1"])).toEqual({
      action: "sweep_status",
      runId: "sweep-1",
    });
    expect(
      parseWorkCommandArgs([
        "sweep",
        "start",
        "--rep",
        "/overview",
        "--pages",
        "/settings, /inbox",
        "--brief",
        "Tighten spacing",
        "--channel",
        "design",
        "--dry-run",
      ]),
    ).toEqual({
      action: "sweep_start",
      runId: undefined,
      connectionId: undefined,
      channel: "design",
      repoRoot: undefined,
      baseSha: undefined,
      brief: "Tighten spacing",
      representativePage: "/overview",
      pages: ["/overview", "/settings", "/inbox"],
      role: undefined,
      lead: undefined,
      dryRun: true,
    });
    expect(
      parseWorkCommandArgs([
        "sweep",
        "approve",
        "sweep-1",
        "--page",
        "/overview",
        "--round",
        "2",
        "--proof",
        "ABCDEF",
        "--direction",
        "Use crisp borders",
      ]),
    ).toEqual({
      action: "sweep_approve",
      runId: "sweep-1",
      pageKey: "/overview",
      round: 2,
      proofKind: "after_screenshot",
      expectedProofSha256: "abcdef",
      directionSummary: "Use crisp borders",
      note: undefined,
      decidedBy: undefined,
    });
    expect(
      parseWorkCommandArgs([
        "sweep",
        "revision",
        "sweep-1",
        "--page=/overview",
        "--round=1",
        "--proof=deadbeef",
        "--note",
        "Needs contrast",
      ]),
    ).toEqual({
      action: "sweep_revision",
      runId: "sweep-1",
      pageKey: "/overview",
      round: 1,
      proofKind: "after_screenshot",
      expectedProofSha256: "deadbeef",
      directionSummary: undefined,
      note: "Needs contrast",
      decidedBy: undefined,
    });
    expect(() => parseWorkCommandArgs(["sweep", "start", "--rep", "/overview"])).toThrow(ScoutCliError);
    expect(() => parseWorkCommandArgs(["sweep", "approve", "sweep-1", "--page", "/overview"])).toThrow(ScoutCliError);
  });

  test("dry-run sweep start previews request payload without calling runtime", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-work-sweep-cli-"));
    const supportDir = join(dir, "support");
    try {
      const run = captureContext(dir, supportDir, "json");
      await runWorkCommand(run.context, [
        "sweep",
        "start",
        "--rep",
        "/overview",
        "--pages",
        "/overview,/settings",
        "--brief",
        "Polish typography",
        "--dry-run",
      ]);
      const payload = JSON.parse(run.stdout.join("")) as {
        dryRun: boolean;
        request: { representativePage: string; pages: Array<{ pageKey: string }>; brief: string };
      };
      expect(payload.dryRun).toBe(true);
      expect(payload.request.representativePage).toBe("/overview");
      expect(payload.request.pages.map((p) => p.pageKey)).toEqual(["/overview", "/settings"]);
      expect(payload.request.brief).toBe("Polish typography");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dispatches sweep list, start, approve, and surfaces 409 stale refusal cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-work-sweep-http-"));
    const supportDir = join(dir, "support");
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });
      if (url.endsWith("/v1/work/sweeps") && method === "POST") {
        return new Response(
          JSON.stringify({
            run: { id: "sweep-live-1", state: "active", connectionId: "local", briefRev: "v1" },
            params: { representativePage: "/overview", pages: [{ pageKey: "/overview" }] },
            representativeOutboxRow: { clientId: "design:rep:/overview:r1" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/work/sweeps/sweep-live-1/approve")) {
        return new Response(
          JSON.stringify({ status: "stale", reason: "Proof digest does not match latest round 2." }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ sweeps: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const startRun = captureContext(dir, supportDir, "plain");
      startRun.context.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:43199";
      await runWorkCommand(startRun.context, [
        "sweep",
        "start",
        "--rep",
        "/overview",
        "--brief",
        "Polish layout",
      ]);
      expect(startRun.stdout.join("")).toContain("Started sweep sweep-live-1");
      expect(calls[0]?.method).toBe("POST");
      expect(calls[0]?.url).toContain("/v1/work/sweeps");

      const approveRun = captureContext(dir, supportDir, "plain");
      approveRun.context.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:43199";
      await expect(
        runWorkCommand(approveRun.context, [
          "sweep",
          "approve",
          "sweep-live-1",
          "--page",
          "/overview",
          "--round",
          "1",
          "--proof",
          "a".repeat(64),
        ]),
      ).rejects.toThrow(/Stale sweep decision rejected/);
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
