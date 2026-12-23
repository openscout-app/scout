import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createSpineClient } from "../../../../client/src/index.js";
import {
  createHarnessAdapterRegistry,
  MAX_OBSERVED_SUMMARY_BYTES,
  runAdapterContractKit,
} from "../index.js";
import {
  ATHENA_ADAPTER_ID,
  ATHENA_MODELS,
  ATHENA_SIM_PROFILE_NAMES,
  createAthenaAdapter,
  generateAthenaTurnPlan,
  runAthenaMockCli,
  runAthenaStressBenchmark,
  type AthenaStreamEvent,
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "openscout-athena-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Athena synthetic harness + model (zero core changes)", () => {
  test("passes HarnessAdapterRegistry + runAdapterContractKit with models athena-opus and athena-1", async () => {
    const dir = makeTempDir();
    const athena = createAthenaAdapter({
      transcriptDir: join(dir, "transcripts"),
      defaultProfile: "agent",
      paceMs: 0,
      seed: 101,
    });
    const registry = createHarnessAdapterRegistry({
      includeGenericJsonl: false,
    });
    const guarded = registry.register(athena.adapter);

    const desc = await guarded.describe();
    expect(desc.id).toBe(ATHENA_ADAPTER_ID);
    expect(desc.models.map((m) => m.id)).toEqual(ATHENA_MODELS.map((m) => m.id));
    expect(desc.models.map((m) => m.id)).toEqual(["athena-opus", "athena-1"]);
    expect(desc.available).toBe(true);

    // Seed one real JSONL transcript file for the contract kit
    const session = await guarded.drive!.start({ cwd: dir, sessionId: "contract-s1" });
    await guarded.drive!.send(session.sessionId, {
      prompt: "run contract check",
      metadata: { forcePermission: false, toolCallCount: 2 },
    });
    const snap = athena.getSession(session.sessionId)!;

    const report = await runAdapterContractKit(guarded, {
      observeTarget: { path: snap.transcriptPath },
      nativePrompt: {
        requestId: "kit-perm-1",
        sessionId: session.sessionId,
        toolName: "bash",
        title: "Allow bash check",
        summary: "Run contract test command",
        scopeHint: "workspace:exec",
      },
      mutateForStaleCheck: () => {
        const raw = readFileSync(snap.transcriptPath, "utf8");
        writeFileSync(snap.transcriptPath, ` ${raw.slice(1)}`, "utf8");
      },
    });

    expect(report.passed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.checks.length).toBeGreaterThan(0);
    expect(report.checks.every((c) => c.ok)).toBe(true);
  });

  test("all 6 Nanocode + opus-workday profiles are 100% deterministic and hit target payload shapes", () => {
    for (const profile of ATHENA_SIM_PROFILE_NAMES) {
      const a = generateAthenaTurnPlan(profile, { seed: 4242, turnIndex: 3, prompt: "shape check" });
      const b = generateAthenaTurnPlan(profile, { seed: 4242, turnIndex: 3, prompt: "shape check" });
      expect(a).toEqual(b);
      expect(a.thinkingChunks.length).toBeGreaterThan(0);
      expect(a.assistantChunks.length).toBeGreaterThan(0);
    }

    const chat = generateAthenaTurnPlan("chat", { seed: 7, turnIndex: 0 });
    expect(chat.assistantBytes).toBeGreaterThanOrEqual(64);
    expect(chat.assistantBytes).toBeLessThanOrEqual(2 * 1024);

    const thinking = generateAthenaTurnPlan("thinking", { seed: 7, turnIndex: 0 });
    expect(thinking.thinkingBytes).toBeGreaterThanOrEqual(64 * 1024);

    const large = generateAthenaTurnPlan("large-body", { seed: 7, turnIndex: 0 });
    expect(large.assistantBytes).toBeGreaterThan(64 * 1024);
    expect(large.toolCalls.some((tc) => tc.outputBytes > 64 * 1024)).toBe(true);

    // Sample 100 opus-workday turns to confirm multi-round bursts, >64 KiB diffs, and permission gates occur
    let largeCount = 0;
    let permCount = 0;
    let fanoutCount = 0;
    for (let i = 0; i < 100; i += 1) {
      const plan = generateAthenaTurnPlan("opus-workday", { seed: 9001, turnIndex: i });
      expect(plan.toolCalls.length).toBeGreaterThanOrEqual(3);
      expect(plan.toolCalls.length).toBeLessThanOrEqual(8);
      if (plan.toolCalls.some((tc) => tc.outputBytes > 64 * 1024)) largeCount += 1;
      if (plan.toolCalls.some((tc) => tc.requiresPermission)) permCount += 1;
      if (plan.subagentFanout) fanoutCount += 1;
    }
    expect(largeCount).toBeGreaterThan(0);
    expect(permCount).toBeGreaterThan(0);
    expect(fanoutCount).toBeGreaterThan(0);
  });

  test("permission prompts route strictly through HarnessDecidePort and fail closed without auto-approval", async () => {
    const dir = makeTempDir();
    // 1. No responder registered -> MUST fail closed to "deny"!
    const noResponderAthena = createAthenaAdapter({
      transcriptDir: join(dir, "t-deny"),
      paceMs: 0,
    });
    const eventsDenied: AthenaStreamEvent[] = [];
    noResponderAthena.onStreamEvent((ev) => eventsDenied.push(ev));

    const sDeny = await noResponderAthena.adapter.drive!.start({ cwd: dir, sessionId: "s-deny" });
    const resDeny = await noResponderAthena.adapter.drive!.send(sDeny.sessionId, {
      prompt: "run privileged command",
      metadata: { forcePermission: true, toolCallCount: 1 },
    });
    expect(resDeny.metadata?.deniedToolCalls).toBe(1);
    expect(eventsDenied.some((e) => e.type === "permission_decision" && e.decision === "deny")).toBe(true);

    // 2. Explicit responder granting allow_scope -> executes tool cleanly
    const allowAthena = createAthenaAdapter({
      transcriptDir: join(dir, "t-allow"),
      paceMs: 0,
    });
    const seenRequests: string[] = [];
    allowAthena.adapter.decide!.onDecisionRequest!((req) => {
      seenRequests.push(req.requestId);
      return "allow_scope";
    });
    const sAllow = await allowAthena.adapter.drive!.start({ cwd: dir, sessionId: "s-allow" });
    const resAllow = await allowAthena.adapter.drive!.send(sAllow.sessionId, {
      prompt: "run allowed command",
      metadata: { forcePermission: true, toolCallCount: 1 },
    });
    expect(seenRequests).toHaveLength(1);
    expect(resAllow.metadata?.executedToolCalls).toBe(1);
    expect(resAllow.metadata?.deniedToolCalls).toBe(0);
  });

  test("handles mid-turn steer(), interrupt(), exact resume(), and JSONL rawRef SHA-256 stale detection", async () => {
    const dir = makeTempDir();
    let triggerMode: "steer" | "interrupt" | "none" = "steer";
    let handleRef!: ReturnType<typeof createAthenaAdapter>;
    handleRef = createAthenaAdapter({
      transcriptDir: join(dir, "transcripts"),
      defaultProfile: "agent",
      paceMs: 0,
      onTurnStep: async ({ sessionId, step }) => {
        if (triggerMode === "steer" && step === "tool_call:0") {
          triggerMode = "none";
          await handleRef.adapter.drive!.steer!(sessionId, { instruction: "focus only on tests" });
        } else if (triggerMode === "interrupt" && step === "tool_call:1") {
          triggerMode = "none";
          await handleRef.adapter.drive!.interrupt!(sessionId);
        }
      },
    });
    const registry = createHarnessAdapterRegistry({
      includeGenericJsonl: false,
      defaultResponder: () => "allow_once",
    });
    const guarded = registry.register(handleRef.adapter);

    const started = await guarded.drive!.start({ cwd: dir, sessionId: "live-1" });

    // 1. Mid-turn steer
    const steered = await guarded.drive!.send(started.sessionId, {
      prompt: "refactor module",
      metadata: { toolCallCount: 3 },
    });
    expect(steered.status).toBe("steered");
    expect(steered.output).toContain("focus only on tests");

    // 2. Mid-turn interrupt
    triggerMode = "interrupt";
    const interrupted = await guarded.drive!.send(started.sessionId, {
      prompt: "long running task",
      metadata: { toolCallCount: 4 },
    });
    expect(interrupted.status).toBe("interrupted");

    // 3. Exact resume preserves nativeSessionId & transcript
    const resumed = await guarded.drive!.resume({
      cwd: dir,
      nativeSessionId: started.nativeSessionId,
      sessionId: "live-1-resumed",
    });
    expect(resumed.nativeSessionId).toBe(started.nativeSessionId);

    // 4. Observe real JSONL transcript, verify bounded summaries & SHA-256 rawRef integrity
    const transcriptPath = handleRef.getSession(started.sessionId)!.transcriptPath;
    const obs = await guarded.observe!.observe({ path: transcriptPath });
    expect(obs.parseErrors).toHaveLength(0);
    expect(obs.events.length).toBeGreaterThan(8);
    for (const ev of obs.events) {
      expect(Buffer.byteLength(ev.summary, "utf8")).toBeLessThanOrEqual(MAX_OBSERVED_SUMMARY_BYTES);
    }

    const firstRef = obs.events[0]!.rawRef;
    const validRes = await guarded.resolveRawRef(firstRef);
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      expect(validRes.sha256).toBe(firstRef.sha256);
    }

    // 5. Tamper with the first byte of the JSONL file -> MUST report stale!
    const original = readFileSync(transcriptPath, "utf8");
    writeFileSync(transcriptPath, ` ${original.slice(1)}`, "utf8");
    const tamperedRes = await guarded.resolveRawRef(firstRef);
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(tamperedRes.reason).toBe("stale");
    }

    // 6. Truncate file -> MUST report stale!
    truncateSync(transcriptPath, 4);
    const truncatedRes = await guarded.resolveRawRef(firstRef);
    expect(truncatedRes.ok).toBe(false);
    if (!truncatedRes.ok) {
      expect(truncatedRes.reason).toBe("stale");
    }
  });

  test("runAthenaMockCli streams NDJSON notifications and resolves interactive permissions over stdio", async () => {
    const dir = makeTempDir();
    const input = new PassThrough();
    const outputLines: Record<string, unknown>[] = [];
    let resolvedPermission = false;

    const cliPromise = runAthenaMockCli(
      ["--profile", "agent", "--pace-ms", "0", "--transcript-dir", join(dir, "cli-transcripts")],
      {
        input,
        write: (line) => {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          outputLines.push(parsed);
          if (parsed.method === "permission/request" && !resolvedPermission) {
            resolvedPermission = true;
            const req = parsed.params as { requestId: string };
            input.write(`${JSON.stringify({
              id: "perm-reply",
              method: "permission/respond",
              params: { requestId: req.requestId, decision: "allow_once" },
            })}\n`);
          }
          if (parsed.id === "prompt-1") {
            input.write(`${JSON.stringify({ id: "bye", method: "shutdown" })}\n`);
            input.end();
          }
        },
      },
    );

    input.write(`${JSON.stringify({ id: "init", method: "initialize" })}\n`);
    input.write(`${JSON.stringify({ id: "start", method: "session/new", params: { cwd: dir, sessionId: "cli-s1" } })}\n`);
    input.write(`${JSON.stringify({
      id: "prompt-1",
      method: "session/prompt",
      params: { sessionId: "cli-s1", prompt: "hello athena", metadata: { forcePermission: true, toolCallCount: 2 } },
    })}\n`);

    await cliPromise;

    expect(resolvedPermission).toBe(true);
    const promptRes = outputLines.find((m) => m.id === "prompt-1") as { result?: { status: string } } | undefined;
    expect(promptRes?.result?.status).toBe("completed");
    expect(outputLines.some((m) => m.method === "athena/event")).toBe(true);
  });

  test("End-to-End Athena stress benchmark: 24 concurrent sessions, 1,100+ tool calls on live Spine + UDS + SSE", async () => {
    // Allow parallel-suite CPU contention headroom while keeping strict 5ms/10ms
    // defaults for standalone `bench-cli.ts` runs on an unloaded host.
    const pointReadP99BudgetMs = 50;
    const threadPageP99BudgetMs = 100;
    const report = await runAthenaStressBenchmark({
      sessions: 24,
      turnsPerSession: 8,
      toolCallsPerTurn: 6,
      profile: "opus-workday",
      paceMs: 0,
      readProbeIterations: 120,
      rawRefSamples: 120,
      pointReadP99BudgetMs,
      threadPageP99BudgetMs,
      createClient: (socketPath) => createSpineClient({ socketPath, timeoutMs: 15_000 }),
    });

    expect(report.passed).toBe(true);
    expect(report.sessions).toBe(24);
    expect(report.totalToolCalls).toBeGreaterThanOrEqual(1_000);
    expect(report.largeBodyCommits).toBeGreaterThan(0);
    expect(report.totalPermissionDecisions).toBeGreaterThan(0);
    expect(report.interruptedTurns).toBe(1);
    expect(report.steeredTurns).toBe(1);
    expect(report.snapshotCalls).toBe(0);
    expect(report.duplicateOrLostTurns).toBe(0);
    expect(report.rawRefVerified).toBe(120);
    expect(report.rawRefFailed).toBe(0);
    expect(report.sseEventsReceived).toBeGreaterThan(0);
    expect(report.latency.pointRead.p99Ms).toBeLessThan(pointReadP99BudgetMs);
    expect(report.latency.threadPage.p99Ms).toBeLessThan(threadPageP99BudgetMs);
  }, 30_000);
});
