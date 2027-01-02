import { testRunContract } from "../../test-run-contract.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
      OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
      OPENSCOUT_BROKER_SOCKET_PATH: "",
      OPENSCOUT_BROKER_SOCKET_ONLY: "",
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

describe("scout work --swarm / start / list / status / wait / cancel CLI", () => {
  test("parses pure-boolean --swarm without swallowing the brief, plus relay, spec, list, wait, cancel, and approve", () => {
    expect(parseWorkCommandArgs(["--swarm", "Review auth middleware"])).toMatchObject({
      action: "work_start",
      swarm: true,
      brief: "Review auth middleware",
      workers: [],
    });

    expect(
      parseWorkCommandArgs([
        "--swarm",
        "--workers",
        "codex/gpt-6.2-astra,opus",
        "--synthesize",
        "claude",
        "--dry-run",
        "Audit session tokens",
      ]),
    ).toMatchObject({
      action: "work_start",
      swarm: true,
      workers: ["codex/gpt-6.2-astra", "opus"],
      synthesize: "claude",
      dryRun: true,
      brief: "Audit session tokens",
    });

    expect(
      parseWorkCommandArgs([
        "start",
        "--mode",
        "relay",
        "--worker",
        "architect",
        "--worker",
        "worker",
        "--no-synthesize",
        "Build parser",
      ]),
    ).toMatchObject({
      action: "work_start",
      mode: "relay",
      workers: ["architect", "worker"],
      synthesize: false,
      brief: "Build parser",
    });

    expect(parseWorkCommandArgs(["list", "--swarm", "--state", "active"])).toEqual({
      action: "work_list",
      swarmOnly: true,
      mode: undefined,
      state: "active",
    });

    expect(parseWorkCommandArgs(["status", "work-run-123"])).toEqual({
      action: "work_status",
      id: "work-run-123",
    });

    expect(parseWorkCommandArgs(["wait", "work-run-123", "--timeout", "45"])).toEqual({
      action: "work_wait",
      id: "work-run-123",
      timeoutSeconds: 45,
    });

    expect(parseWorkCommandArgs(["cancel", "work-run-123", "--reason", "Superseded"])).toEqual({
      action: "work_cancel",
      id: "work-run-123",
      reason: "Superseded",
    });

    expect(
      parseWorkCommandArgs(["approve", "sweep-1", "--page", "/home", "--round", "1", "--proof", "a".repeat(64)]),
    ).toMatchObject({
      action: "sweep_approve",
      runId: "sweep-1",
      pageKey: "/home",
      round: 1,
    });
  });

  test("dispatches --swarm start, list, status, wait, and cancel over /v1/work/*", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-work-swarm-cli-"));
    const supportDir = join(dir, "support");
    const specPath = join(dir, "plan.json");
    writeFileSync(
      specPath,
      JSON.stringify({ brief: "From spec file", mode: "panel", workers: ["codex", "claude"] }),
      "utf8",
    );

    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let waitPolls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/v1/node")) return Response.json({ id: "node", capabilities: ["scout.run-contract/v1", "scout.work-coverage/v1"] });
      if (url.endsWith("/v1/work/start") && method === "POST") {
        expect(new Headers(init?.headers).get("x-scout-include")).toBe("machine");
        return new Response(
          JSON.stringify({
            dryRun: Boolean(body?.dryRun),
            workId: "work-run-abc123",
            runId: "run-abc123",
            mode: "panel",
            title: "From spec file",
            brief: body?.brief ?? "From spec file",
            projectPath: dir,
            state: body?.dryRun ? "planned" : "active",
            followUrl: "http://127.0.0.1:43120/work/work-run-abc123",
            topology: {
              kind: "swarm",
              isSwarm: true,
              rootWorkId: "work-run-abc123",
              memberCount: 3,
              activeCount: 2,
              completedCount: 0,
              failedCount: 0,
              waitingCount: 1,
              members: [],
            },
            workers: [
              { index: 0, label: "codex", raw: "codex", stageRole: "worker", stageIndex: 0, resolutionSource: "runtime", harness: "codex", projectPath: dir, flightId: "flt-1", state: "queued" },
              { index: 1, label: "claude", raw: "claude", stageRole: "worker", stageIndex: 0, resolutionSource: "runtime", harness: "claude", projectPath: dir, flightId: "flt-2", state: "queued" },
            ],
            synthesizer: { index: 2, label: "opus", raw: "opus", stageRole: "synthesizer", stageIndex: 1, resolutionSource: "profile", profile: "opus", harness: "claude", projectPath: dir, state: "planned" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/work/runs/work-run-abc123?usage=1") && method === "GET") {
        return Response.json({ workId: "work-run-abc123", participants: [
          { role: "lead", label: "lead", attempt: "current", coverage: "unknown" },
        ], totals: { eventCount: 0 } });
      }

      if (url.includes("/v1/work/runs/work-run-abc123") && method === "GET") {
        waitPolls += 1;
        return new Response(
          JSON.stringify({
            runId: "run-abc123",
            workId: "work-run-abc123",
            mode: "panel",
            title: "From spec file",
            brief: "From spec file",
            projectPath: dir,
            state: waitPolls >= 2 ? "partial" : "active",
            coverage: { completed: waitPolls >= 2 ? 1 : 0, total: 2, minCompleted: 2, optionalIndices: [], waivers: [], gaps: waitPolls >= 2 ? [1] : [], met: false },
            followUrl: "http://127.0.0.1:43120/work/work-run-abc123",
            topology: {
              kind: "swarm",
              isSwarm: true,
              rootWorkId: "work-run-abc123",
              memberCount: 2,
              activeCount: waitPolls >= 2 ? 0 : 2,
              completedCount: waitPolls >= 2 ? 2 : 0,
              failedCount: 0,
              waitingCount: 0,
              members: [],
            },
            workers: [
              { index: 0, label: "codex", raw: "codex", stageRole: "worker", stageIndex: 0, resolutionSource: "runtime", projectPath: dir, flightId: "flt-1", state: waitPolls >= 2 ? "completed" : "running" },
              { index: 1, label: "claude", state: waitPolls >= 2 ? "failed" : "running" },
            ],
            synthesizer: { index: 2, label: "opus", raw: "opus", stageRole: "synthesizer", stageIndex: 1, resolutionSource: "profile", projectPath: dir, state: waitPolls >= 2 ? "completed" : "planned", output: waitPolls >= 2 ? "Final synthesis." : null },
            createdAt: 1000,
            updatedAt: 2000,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/work/work-run-abc123/cancel") && method === "POST") {
        return new Response(
          JSON.stringify({
            workId: "work-run-abc123",
            runId: "run-abc123",
            state: "cancelled",
            cancelledFlightIds: ["flt-1", "flt-2"],
            alreadyTerminal: false,
            reason: "Stop",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      return new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    try {
      const startRun = captureContext(dir, supportDir, "plain");
      startRun.context.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:43199";
      await runWorkCommand(startRun.context, ["--spec", specPath, "--synthesize", "opus", "--min-completed", "2"]);
      const out = startRun.stdout.join("");
      expect(out).toContain("work-run-abc123");
      expect(out).toContain("http://127.0.0.1:43120/work/work-run-abc123");
      expect(calls.find(call => call.method === "POST")?.body).toMatchObject({ brief: "From spec file", synthesize: "opus", minCompleted: 2 });

      const usage = captureContext(dir, supportDir, "plain");
      usage.context.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:43199";
      await runWorkCommand(usage.context, ["status", "work-run-abc123", "--usage"]);
      expect(usage.stdout.join("")).toContain("Observed total: unknown");

      const runContract = testRunContract();
      await expect(runWorkCommand(startRun.context, ["--spec", specPath, "--run-contract", "{}"])).rejects.toThrow("runContract");
      expect(calls.filter(call => call.method === "POST")).toHaveLength(1);
      writeFileSync(specPath, JSON.stringify({ brief: "Contracted panel", runContract }));
      await runWorkCommand(startRun.context, ["--spec", specPath]);
      expect(calls.at(-1)?.body).toMatchObject({ brief: "Contracted panel", runContract });

      const waitRun = captureContext(dir, supportDir, "plain");
      waitRun.context.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:43199";
      await runWorkCommand(waitRun.context, ["wait", "work-run-abc123", "--timeout", "10"]);
      expect(waitRun.stdout.join("")).toContain("Final synthesis.");
      expect(waitRun.stdout.join("")).toContain("partial");
      expect(waitRun.stdout.join("")).toContain("gaps      #2 claude");
      expect(waitPolls).toBe(2);

      const cancelRun = captureContext(dir, supportDir, "plain");
      cancelRun.context.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:43199";
      await runWorkCommand(cancelRun.context, ["cancel", "work-run-abc123", "--reason", "Stop"]);
      expect(cancelRun.stdout.join("")).toContain("Cancelled work-run-abc123 (2 active flights cancelled)");
    } finally {
      globalThis.fetch = originalFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("previews a plan's watcher, lays the flags over the spec's, and refuses a runtime that would drop it", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "scout-work-watch-")));
    const specPath = join(dir, "plan.json");
    writeFileSync(specPath, JSON.stringify({ brief: "Ship the inbox", watch: { setup: "design", every: "4h", anchors: ["STORY.md"] } }));
    const bodies: any[] = [];
    let capabilities: string[] = [];
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (request) => {
        if (new URL(request.url).pathname === "/v1/node") return Response.json({ id: "node", capabilities });
        const body = await request.json() as any;
        bodies.push(body);
        return Response.json({
          dryRun: true, workId: "work-run-1", runId: "run-1", mode: "panel", title: "t", brief: body.brief, projectPath: dir, state: "planned",
          followUrl: "http://127.0.0.1/work/work-run-1", topology: { kind: "swarm", isSwarm: true, members: [] }, workers: [], synthesizer: null,
          watch: { ...body.watch, seat: "watcher", everyMs: 1, paths: body.watch.paths ?? [], session: "fresh", projectRoot: dir, executionMode: "work", runtime: "claude/opus", assignmentId: null },
        });
      },
    });
    try {
      const run = async (...args: string[]) => {
        const { context, stdout } = captureContext(dir, dir, "plain");
        context.env.OPENSCOUT_BROKER_URL = `http://127.0.0.1:${server.port}`;
        await runWorkCommand(context, args);
        return stdout.join("");
      };
      await expect(run("--spec", specPath, "--dry-run")).rejects.toThrow("scout.watch-setups/v1");
      expect(bodies).toEqual([]);
      capabilities = ["scout.watch-setups/v1"];
      expect(await run("--spec", specPath, "--dry-run", "--watch-every", "1h", "--watch-path", join(dir, "src")))
        .toContain("watcher   design · every 1h · claude/opus · fresh session · work · paths src · anchors STORY.md");
      expect(bodies[0].watch).toEqual({ setup: "design", every: "1h", anchors: ["STORY.md"], paths: ["src"] });
      await run("--swarm", "--watch", "watcher", "--watch-anchor", "STORY.md", "--dry-run", "Ship the inbox");
      expect(bodies[1]).toMatchObject({ dryRun: true, watch: { setup: "watcher", anchors: ["STORY.md"] } });
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a dry run says who will answer each worker, --route moves one, and status says who did", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "scout-work-route-")));
    const specPath = join(dir, "plan.json");
    writeFileSync(specPath, JSON.stringify({ brief: "Review", workers: ["opus", "kimi", "codex/gpt-6.3-astra"], synthesize: false }));
    const worker = (index: number, raw: string, route: object, more: object = {}) =>
      ({ index, label: raw, raw, stageRole: "worker", stageIndex: 0, state: "planned", route, ...more });
    const claude = { harness: "claude", harnessLabel: "Claude Code", model: "claude-opus-5-6", pinned: true, account: "Claude Max plan", availability: "not_verified", detail: "Scout has no list of the models this Claude Code account can use." };
    const kimi = { harness: "kimi", harnessLabel: "Kimi Code", model: null, pinned: false, account: null, availability: "not_verified", detail: "Kimi Code picks the model when it starts." };
    const codex = { harness: "codex", harnessLabel: "Codex", model: "gpt-6.3-astra", pinned: true, account: null, availability: "verified", detail: "Codex's model list for this account includes it.", listedAt: Date.UTC(2026, 10, 5) };
    const run = {
      workId: "work-run-1", runId: "run-1", mode: "panel", title: "t", brief: "Review", projectPath: dir, createdAt: 1,
      followUrl: "http://127.0.0.1/work/work-run-1", topology: { kind: "swarm", isSwarm: true, members: [] }, synthesizer: null,
    };
    const sent = { harness: "codex", model: "gpt-6.3-astra" };
    const bodies: any[] = [];
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (request) => {
        if (request.method === "GET") {
          return Response.json({ ...run, state: "active", workers: [
            worker(0, "opus", claude, { state: "working" }),
            worker(1, "codex", codex, { state: "completed", answered: { harness: "codex", model: "gpt-6.2-sol", sent, substituted: true } }),
            worker(2, "codex", codex, { state: "completed", answered: { harness: "codex", model: null, sent, substituted: false } }),
          ] });
        }
        const body = await request.json() as any;
        bodies.push(body);
        if (body.workers.includes("k3")) return Response.json({ error: '"k3" matches 2 models. Name one of these workers:\n  kimi  (K3)' }, { status: 400 });
        return Response.json({
          ...run, dryRun: true, state: "planned", warnings: ["Not confirmed before launch: kimi (model not pinned)."],
          workers: [worker(0, "opus", claude), worker(1, "kimi", kimi), worker(2, "codex", codex), worker(3, "codex", codex)],
        });
      },
    });
    try {
      const work = async (outputMode: "plain" | "json", ...args: string[]) => {
        const { context, stdout } = captureContext(dir, dir, outputMode);
        context.env.OPENSCOUT_BROKER_URL = `http://127.0.0.1:${server.port}`;
        await runWorkCommand(context, args);
        return stdout.join("");
      };
      const plan = await work("plain", "--spec", specPath, "--dry-run", "--route", "2=codex/gpt-6.3-astra");
      expect(bodies[0].workers).toEqual(["opus", "codex/gpt-6.3-astra", "codex/gpt-6.3-astra"]);
      expect(plan).toContain([
        "  1. opus  planned",
        "     model     claude-opus-5-6",
        "     harness   Claude Code",
        "     account   Claude Max plan",
        "     available not verified. Scout has no list of the models this Claude Code account can use.",
        "  2. kimi  planned",
        "     model     account default, not pinned",
        "     harness   Kimi Code",
        "     account   not reported",
        "     available not verified. Kimi Code picks the model when it starts.",
        "  3. codex  planned",
        "     model     gpt-6.3-astra",
        "     harness   Codex",
        "     account   not reported",
        "     available verified. Codex's model list for this account includes it. List from 2026-11-05.",
        "  4. codex  planned",
        "     same route as 3",
        "",
        "warning: Not confirmed before launch: kimi (model not pinned).",
        "",
        "Change one worker with --route <n>=<worker>.",
      ].join("\n"));
      expect(JSON.parse(await work("json", "--spec", specPath, "--dry-run")).workers[2].route).toEqual(codex);

      // The runtime's words reach the operator without the HTTP envelope.
      const refused = await work("plain", "--workers", "k3", "--dry-run", "Review").catch((error) => error);
      expect(refused).toBeInstanceOf(ScoutCliError);
      expect(refused.message).toBe('"k3" matches 2 models. Name one of these workers:\n  kimi  (K3)');
      const before = bodies.length;
      await expect(work("plain", "--spec", specPath, "--route", "4=codex", "--dry-run")).rejects.toThrow("the plan lists 3");
      await expect(work("plain", "--route", "1=codex", "--dry-run", "Review")).rejects.toThrow("needs a worker list");
      expect(bodies).toHaveLength(before);

      const status = await work("plain", "status", "work-run-1");
      expect(status).toContain("     expected  claude-opus-5-6 on claude");
      expect(status).toContain("     answered  gpt-6.2-sol on codex. SUBSTITUTED: launched as gpt-6.3-astra on codex");
      expect(status).toContain("     answered  model not reported on codex. Launched as gpt-6.3-astra on codex");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses bakeoff --no-worktrees, pool --items/--item/--items-file/--concurrency, and work retry alias", () => {
    expect(
      parseWorkCommandArgs([
        "--swarm",
        "--mode",
        "bakeoff",
        "--no-worktrees",
        "--workers",
        "codex,claude",
        "Implement LRU cache",
      ]),
    ).toMatchObject({
      action: "work_start",
      mode: "bakeoff",
      worktrees: false,
      workers: ["codex", "claude"],
      brief: "Implement LRU cache",
    });

    expect(
      parseWorkCommandArgs([
        "--swarm",
        "--mode",
        "pool",
        "--items",
        "a.ts,b.ts",
        "--item",
        "c.ts",
        "--concurrency",
        "2",
        "--optional", "2,3",
        "Add unit tests",
      ]),
    ).toMatchObject({
      action: "work_start",
      mode: "pool",
      items: ["a.ts", "b.ts", "c.ts"],
      concurrency: 2,
      optionalIndices: [1, 2],
      brief: "Add unit tests",
    });

    expect(() =>
      parseWorkCommandArgs(["--swarm", "--mode", "pool", "--concurrency", "0", "Bad"]),
    ).toThrow(ScoutCliError);

    expect(parseWorkCommandArgs(["retry", "work-123", "--attempt", "2"])).toEqual({
      action: "work_retry",
      args: ["work-123", "--attempt", "2"],
    });
  });
});

test("work status separates exact trailer matches from landing and deployment ancestry", async () => {
  const { workEvidence } = await import("./work-evidence.ts");
  const dir = mkdtempSync(join(tmpdir(), "work-evidence-"));
  const git = async (...args: string[]) => {
    const child = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
      "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, stdout: "pipe" });
    expect(await child.exited).toBe(0);
  };
  try {
    await git("init", "-q", "-b", "main");
    await git("commit", "--allow-empty", "-m", "work-1 in ordinary prose");
    await git("commit", "--allow-empty", "-m", "Implement", "-m", "Scout-Work: work-1");
    await git("switch", "-qc", "topic");
    await git("commit", "--allow-empty", "-m", "Follow up", "-m", "Scout-Work: work-1");
    await git("commit", "--allow-empty", "-m", "Other", "-m", "Scout-Work: work-10");
    const report = await workEvidence(dir, "work-1", "main", "main~1");
    expect(report.commits.map(c => [c.inBase, c.inDeployment])).toEqual([[false, false], [true, false]]);
    expect((await workEvidence(dir, "work-1", "main", "main")).commits[1]?.inDeployment).toBe(true);
    expect((await workEvidence(dir, "work-1", "main")).commits[1]?.inDeployment).toBeNull();
    expect(() => parseWorkCommandArgs(["status", "work-1", "--deployed", "main"])).toThrow("--base");
    expect(parseWorkCommandArgs(["status", "work-1", "--base", "main"])).toMatchObject({ base: "main" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
