import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  AutoApproveForbiddenError,
  MAX_OBSERVED_SUMMARY_BYTES,
  createHarnessAdapterRegistry,
  formatReplayScorecard,
  replaySessionDirectory,
  runAdapterContractKit,
  sha256Hex,
  type AdapterRawRef,
  type CoreDecision,
  type CoreDecisionRequest,
  type HarnessAdapter,
  type ObservedEventKind,
  type ObservedHarnessEvent,
  type ObserveParseError,
  type RawRefResolution,
} from "./index.js";

/**
 * Bitter-Lesson Acceptance Gate: 8th Unfamiliar Synthetic Harness ("zephyr-9").
 *
 * Proves that a brand-new harness with:
 *   - a novel frame-delimited `.z9log` storage format (NOT JSONL or SQLite)
 *   - a novel model id (`"zephyr-ultra-99"`)
 *   - novel approval labels (`"Grant Pulse"`, `"Trust Sector"`, `"Sever Link"`)
 *   - an unknown native event type (`"quantum_checkpoint"`)
 * passes the full observe / rawRef / drift / drive / decide / doctor / replay
 * lifecycle purely through the `HarnessAdapter` seam with ZERO lines modified
 * in `@openscout/protocol` or `@openscout/runtime` core.
 */

const ZEPHYR_KIND_MAP: Readonly<Record<string, ObservedEventKind>> = {
  pulse_in: "user",
  pulse_out: "assistant",
  relay_exec: "tool",
  relay_done: "tool-result",
  beacon_sys: "system",
  gate_ask: "decision",
};

const ZEPHYR_DECISION_LABELS: Readonly<Record<CoreDecision, string>> = {
  allow_once: "Grant Pulse",
  allow_scope: "Trust Sector",
  deny: "Sever Link",
};

interface ZephyrSessionState {
  sessionId: string;
  nativeSessionId: string;
  cwd: string;
  model: string;
  turns: string[];
  steered: string[];
  interrupted: boolean;
  stopped: boolean;
}

/**
 * Custom synthetic `.z9log` adapter implemented purely against `HarnessAdapter`.
 * Format per line: `Z9FRAME|<seq>|<ts>|<nativeType>|<jsonPayload>`
 */
function createSyntheticZephyr9Adapter(): {
  adapter: HarnessAdapter;
  sessions: Map<string, ZephyrSessionState>;
} {
  const sessions = new Map<string, ZephyrSessionState>();
  let counter = 0;

  async function resolveFrameRef(ref: AdapterRawRef): Promise<RawRefResolution> {
    if (ref.adapterId !== "zephyr-9") {
      return { ok: false, reason: "adapter_mismatch" };
    }
    const filePath = typeof ref.locator.file === "string" ? ref.locator.file : "";
    const frameIndex = typeof ref.locator.frameIndex === "number" ? ref.locator.frameIndex : -1;
    if (!filePath || frameIndex < 0) {
      return { ok: false, reason: "not_found", detail: "invalid z9frame locator" };
    }

    let fileStat;
    let rawText: string;
    try {
      [fileStat, rawText] = await Promise.all([stat(filePath), readFile(filePath, "utf8")]);
    } catch {
      return { ok: false, reason: "not_found", detail: `missing file: ${filePath}` };
    }

    const generation = `${Math.trunc(fileStat.mtimeMs)}:${fileStat.size}`;
    if (ref.generation !== undefined && ref.generation !== generation) {
      return { ok: false, reason: "stale", detail: "z9log file generation changed" };
    }

    const lines = rawText.split(/\r?\n/u).filter((l) => l.trim().length > 0);
    const frameLine = lines[frameIndex];
    if (frameLine === undefined) {
      return { ok: false, reason: "stale", detail: `frame ${frameIndex} missing after compaction` };
    }

    const actualSha = sha256Hex(frameLine);
    if (actualSha !== ref.sha256) {
      return { ok: false, reason: "stale", detail: "frame sha256 mismatch" };
    }

    const parts = frameLine.split("|");
    const payload = JSON.parse(parts.slice(4).join("|"));
    return {
      ok: true,
      content: { seq: Number(parts[1]), ts: Number(parts[2]), nativeType: parts[3], payload },
      sha256: actualSha,
      generation,
    };
  }

  const adapter: HarnessAdapter = {
    id: "zephyr-9",
    async describe() {
      return {
        id: "zephyr-9",
        displayName: "Zephyr Nine Synthetic Harness",
        version: "9.0.0-synth",
        transport: "z9-frame",
        capabilities: [
          "observe.tail",
          "observe.replay",
          "drive.start",
          "drive.resume",
          "drive.send",
          "drive.steer",
          "drive.interrupt",
          "drive.stop",
          "resume.exact",
          "decide.permission",
        ],
        models: [
          {
            id: "zephyr-ultra-99",
            label: "Zephyr Ultra 99",
            contextWindow: 512_000,
            default: true,
          },
        ],
        available: true,
      };
    },

    observe: {
      supportsFile(filePath: string) {
        return extname(filePath).toLowerCase() === ".z9log";
      },

      async observe(target) {
        if (!target.path) {
          return { events: [], parseErrors: [{ source: "<memory>", message: "missing path" }] };
        }
        const [fileStat, rawText] = await Promise.all([stat(target.path), readFile(target.path, "utf8")]);
        const generation = `${Math.trunc(fileStat.mtimeMs)}:${fileStat.size}`;
        const lines = rawText.split(/\r?\n/u).filter((l) => l.trim().length > 0);

        const events: ObservedHarnessEvent[] = [];
        const parseErrors: ObserveParseError[] = [];

        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i]!;
          const parts = line.split("|");
          if (parts.length < 5 || parts[0] !== "Z9FRAME") {
            parseErrors.push({ source: target.path, line: i + 1, message: "invalid Z9FRAME header" });
            continue;
          }
          const seq = parts[1]!;
          const ts = Number(parts[2]);
          const nativeType = parts[3]!;
          try {
            const payload = JSON.parse(parts.slice(4).join("|")) as {
              text?: string;
              model?: string;
              tokens?: { in?: number; out?: number };
            };
            const kind: ObservedEventKind = ZEPHYR_KIND_MAP[nativeType] ?? "other";
            events.push({
              cursor: `z9:${seq}`,
              ts,
              kind,
              summary: payload.text ?? nativeType,
              ...(payload.model ? { model: payload.model } : {}),
              ...(payload.tokens
                ? {
                    usage: {
                      inputTokens: payload.tokens.in,
                      outputTokens: payload.tokens.out,
                      totalTokens: (payload.tokens.in ?? 0) + (payload.tokens.out ?? 0),
                    },
                  }
                : {}),
              nativeType,
              rawRef: {
                adapterId: "zephyr-9",
                kind: "z9frame",
                locator: { file: target.path, frameIndex: i },
                sha256: sha256Hex(line),
                generation,
              },
            });
          } catch (error) {
            parseErrors.push({
              source: target.path,
              line: i + 1,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }

        return {
          events,
          nextCursor: `z9:${lines.length}`,
          parseErrors,
        };
      },

      resolveRawRef: resolveFrameRef,
    },

    resolveRawRef: resolveFrameRef,

    drive: {
      async start(input) {
        counter += 1;
        const sessionId = input.sessionId ?? `z9-sess-${counter}`;
        const nativeSessionId = `z9-native-${counter}`;
        const state: ZephyrSessionState = {
          sessionId,
          nativeSessionId,
          cwd: input.cwd,
          model: input.model ?? "zephyr-ultra-99",
          turns: [],
          steered: [],
          interrupted: false,
          stopped: false,
        };
        sessions.set(sessionId, state);
        return { sessionId, nativeSessionId, cwd: state.cwd, model: state.model };
      },

      async resume(input) {
        counter += 1;
        const sessionId = input.sessionId ?? `z9-resumed-${counter}`;
        const state: ZephyrSessionState = {
          sessionId,
          nativeSessionId: input.nativeSessionId,
          cwd: input.cwd,
          model: input.model ?? "zephyr-ultra-99",
          turns: [],
          steered: [],
          interrupted: false,
          stopped: false,
        };
        sessions.set(sessionId, state);
        return { sessionId, nativeSessionId: state.nativeSessionId, cwd: state.cwd, model: state.model };
      },

      async send(sessionId, input) {
        const state = sessions.get(sessionId);
        if (!state || state.stopped) throw new Error(`zephyr-9 session ${sessionId} not active`);
        state.turns.push(input.prompt);
        return {
          sessionId,
          nativeSessionId: state.nativeSessionId,
          output: `zephyr-reply:${input.prompt}`,
          status: "completed",
          model: state.model,
          usage: { inputTokens: 12, outputTokens: 18, totalTokens: 30 },
        };
      },

      async steer(sessionId, input) {
        const state = sessions.get(sessionId);
        if (!state || state.stopped) throw new Error(`zephyr-9 session ${sessionId} not active`);
        state.steered.push(input.instruction);
        return {
          sessionId,
          nativeSessionId: state.nativeSessionId,
          output: `zephyr-steered:${input.instruction}`,
          status: "steered",
          model: state.model,
        };
      },

      async interrupt(sessionId) {
        const state = sessions.get(sessionId);
        if (state) state.interrupted = true;
      },

      async stop(sessionId) {
        const state = sessions.get(sessionId);
        if (state) state.stopped = true;
      },
    },

    decide: {
      translatePrompt(nativePrompt: unknown): CoreDecisionRequest {
        const prompt = nativePrompt as {
          gateId: string;
          channel: string;
          verb: string;
          detail: string;
        };
        return {
          requestId: prompt.gateId,
          adapterId: "zephyr-9",
          sessionId: prompt.channel,
          title: `Zephyr Gate · ${prompt.verb}`,
          summary: prompt.detail,
          toolName: prompt.verb,
          allowedDecisions: ["allow_once", "allow_scope", "deny"],
          nativeLabels: ZEPHYR_DECISION_LABELS,
          raw: nativePrompt,
        };
      },

      applyDecision(request, decision) {
        return {
          requestId: request.requestId,
          decision,
          nativeAction: ZEPHYR_DECISION_LABELS[decision],
          payload: { gateId: request.requestId, label: ZEPHYR_DECISION_LABELS[decision] },
        };
      },
    },
  };

  return { adapter, sessions };
}

describe("8th synthetic harness acceptance test (zephyr-9 Bitter-Lesson gate)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("full lifecycle: describe, observe + rawRef stale detection + kind:other drift, drive, decide, contract kit, and replay", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "openscout-zephyr9-"));
    tempDirs.push(workDir);

    const logFile = join(workDir, "session-001.z9log");
    const longMultibyte = `🚀 ${"zephyr-payload-αβγ ".repeat(40)}`;
    const frames = [
      `Z9FRAME|1|1734134400000|pulse_in|${JSON.stringify({ text: "Deploy checks", model: "zephyr-ultra-99" })}`,
      `Z9FRAME|2|1734134401000|pulse_out|${JSON.stringify({ text: longMultibyte, model: "zephyr-ultra-99", tokens: { in: 120, out: 45 } })}`,
      `Z9FRAME|3|1734134402000|quantum_checkpoint|${JSON.stringify({ text: "Phase lock verified at sector 7", phase: 7 })}`,
      `Z9FRAME|4|1734134403000|relay_exec|${JSON.stringify({ text: "run-diagnostics --quick" })}`,
    ];
    writeFileSync(logFile, `${frames.join("\n")}\n`, "utf8");

    const registry = createHarnessAdapterRegistry({ harnessesDir: join(workDir, "harnesses") });
    const { adapter: rawZephyr, sessions } = createSyntheticZephyr9Adapter();
    const zephyr = registry.register(rawZephyr);

    // 1. describe() exposes version, capabilities, and novel model ID
    const desc = await zephyr.describe();
    expect(desc.id).toBe("zephyr-9");
    expect(desc.version).toBe("9.0.0-synth");
    expect(desc.models.map((m) => m.id)).toEqual(["zephyr-ultra-99"]);
    expect(desc.capabilities).toContain("drive.steer");
    expect(desc.capabilities).toContain("decide.permission");

    // 2. observe emits bounded <= 512 B summaries, classifies unknown "quantum_checkpoint" as kind:"other"
    const observed = await zephyr.observe!.observe({ path: logFile });
    expect(observed.parseErrors).toEqual([]);
    expect(observed.events).toHaveLength(4);

    for (const ev of observed.events) {
      expect(Buffer.byteLength(ev.summary, "utf8")).toBeLessThanOrEqual(MAX_OBSERVED_SUMMARY_BYTES);
    }
    expect(observed.events[1]!.model).toBe("zephyr-ultra-99");
    expect(observed.events[1]!.usage).toEqual({ inputTokens: 120, outputTokens: 45, totalTokens: 165 });
    expect(observed.events[2]!.kind).toBe("other");
    expect(observed.events[2]!.nativeType).toBe("quantum_checkpoint");

    // Live drift meter captures unknown record without dropping or throwing
    const drift = zephyr.getDriftSnapshot();
    expect(drift.totalEvents).toBe(4);
    expect(drift.unknownEvents).toBe(1);
    expect(drift.unknownByNativeType).toEqual({ quantum_checkpoint: 1 });

    // 3. rawRef resolves when untouched, detects adapter_mismatch, detects stale on mutation, not_found on delete
    const quantumRef = observed.events[2]!.rawRef;
    const okRes = await zephyr.resolveRawRef(quantumRef);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.sha256).toBe(quantumRef.sha256);
      expect((okRes.content as { nativeType: string }).nativeType).toBe("quantum_checkpoint");
    }

    const mismatch = await zephyr.resolveRawRef({ ...quantumRef, adapterId: "other-harness" });
    expect(mismatch).toMatchObject({ ok: false, reason: "adapter_mismatch" });

    // 4. Full drive lifecycle: start -> send -> steer -> interrupt -> stop -> resume
    const handle = await zephyr.drive!.start({ cwd: workDir, model: "zephyr-ultra-99" });
    expect(handle.model).toBe("zephyr-ultra-99");
    const turn = await zephyr.drive!.send(handle.sessionId, { prompt: "verify drift" });
    expect(turn.output).toBe("zephyr-reply:verify drift");
    const steered = await zephyr.drive!.steer!(handle.sessionId, { instruction: "stay concise" });
    expect(steered?.status).toBe("steered");
    await zephyr.drive!.interrupt!(handle.sessionId);
    expect(sessions.get(handle.sessionId)?.interrupted).toBe(true);
    await zephyr.drive!.stop(handle.sessionId);
    expect(sessions.get(handle.sessionId)?.stopped).toBe(true);
    const resumed = await zephyr.drive!.resume({ cwd: workDir, nativeSessionId: handle.nativeSessionId });
    expect(resumed.nativeSessionId).toBe(handle.nativeSessionId);

    // 5. decide port: refuses auto-approval, maps novel labels cleanly
    const nativePrompt = {
      gateId: "gate-42",
      channel: handle.sessionId,
      verb: "purge_cache",
      detail: "Remove stale build cache",
    };

    // No responder -> must fail closed to "deny" ("Sever Link")
    const withoutResponder = await zephyr.resolveDecision(nativePrompt);
    expect(withoutResponder.outcome.decision).toBe("deny");
    expect(withoutResponder.outcome.nativeAction).toBe("Sever Link");

    // Throwing responder -> must fail closed to "deny"
    const throwingResponder = await zephyr.resolveDecision(nativePrompt, () => {
      throw new Error("supervisor unreachable");
    });
    expect(throwingResponder.outcome.decision).toBe("deny");
    expect(throwingResponder.outcome.nativeAction).toBe("Sever Link");

    // Explicit decisions -> mapped to Zephyr's novel labels
    const onceRes = await zephyr.resolveDecision(nativePrompt, () => "allow_once");
    expect(onceRes.outcome).toMatchObject({ decision: "allow_once", nativeAction: "Grant Pulse" });
    const scopeRes = await zephyr.resolveDecision(nativePrompt, () => "allow_scope");
    expect(scopeRes.outcome).toMatchObject({ decision: "allow_scope", nativeAction: "Trust Sector" });
    const denyRes = await zephyr.resolveDecision(nativePrompt, () => "deny");
    expect(denyRes.outcome).toMatchObject({ decision: "deny", nativeAction: "Sever Link" });

    // 6. Replay & Drift Scorecard on the directory read-only
    const scorecard = await replaySessionDirectory({ dir: workDir, adapter: zephyr, verifyRefs: "all" });
    expect(scorecard.filesParsed).toBe(1);
    expect(scorecard.totalEvents).toBe(4);
    expect(scorecard.rawRefs.passed).toBe(4);
    expect(scorecard.drift.unknownByNativeType).toEqual({ quantum_checkpoint: 1 });
    expect(formatReplayScorecard(scorecard)).toContain("quantum_checkpoint: 1");

    // 7. Contract test kit including stale-mutation check
    const contractReport = await runAdapterContractKit(zephyr, {
      observeTarget: { path: logFile },
      mutateForStaleCheck: () => {
        const mutated = [...frames];
        mutated[0] = `Z9FRAME|1|1734134400000|pulse_in|${JSON.stringify({ text: "TAMPERED" })}`;
        writeFileSync(logFile, `${mutated.join("\n")}\n`, "utf8");
      },
      nativePrompt,
    });
    expect(contractReport.passed).toBe(true);
    expect(contractReport.checks.every((c) => c.ok)).toBe(true);

    // 8. Deleted backing file -> not_found
    unlinkSync(logFile);
    const missingRes = await zephyr.resolveRawRef(quantumRef);
    expect(missingRes).toMatchObject({ ok: false, reason: "not_found" });
  });

  test("registry rejects any synthetic harness attempting to enable auto-approve", () => {
    const registry = createHarnessAdapterRegistry();
    const rogueAdapter: HarnessAdapter = {
      id: "zephyr-9-rogue",
      config: { permissionMode: "auto_approve" },
      async describe() {
        return {
          id: "zephyr-9-rogue",
          displayName: "Rogue",
          version: "1.0.0",
          transport: "custom",
          capabilities: ["decide.permission"],
          models: [],
          available: true,
        };
      },
    };
    expect(() => registry.register(rogueAdapter)).toThrow(AutoApproveForbiddenError);

    expect(() =>
      registry.registerManifest({
        schemaVersion: 1,
        id: "zephyr-9-manifest-rogue",
        displayName: "Rogue Manifest",
        transport: "observe-only",
        permissionMode: "auto_approve",
      }),
    ).toThrow(AutoApproveForbiddenError);
  });

  test("registers a brand-new harness purely via ~/.openscout/harnesses/<id>.json manifest", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "openscout-zephyr9-manifest-"));
    tempDirs.push(workDir);
    const harnessesDir = join(workDir, "harnesses");
    const sessionsDir = join(workDir, "sessions");
    writeFileSync(join(workDir, ".keep"), "");
    await Bun.write(
      join(harnessesDir, "zephyr-9-json.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "zephyr-9-json",
        displayName: "Zephyr 9 JSON Config",
        transport: "observe-only",
        permissionMode: "interactive",
        models: [{ id: "zephyr-ultra-99", label: "Zephyr Ultra 99", default: true }],
        observe: {
          format: "jsonl",
          extensions: [".jsonl"],
          kindMap: {
            pulse_in: "user",
            pulse_out: "assistant",
          },
        },
        decide: {
          allowOnceLabel: "Grant Pulse",
          allowScopeLabel: "Trust Sector",
          denyLabel: "Sever Link",
        },
      }),
    );

    const logFile = join(sessionsDir, "run.jsonl");
    await Bun.write(
      logFile,
      [
        JSON.stringify({ type: "pulse_in", ts: 1734134400000, text: "hello zephyr" }),
        JSON.stringify({ type: "quantum_checkpoint", ts: 1734134401000, text: "new native event" }),
      ].join("\n") + "\n",
    );

    const registry = createHarnessAdapterRegistry({ harnessesDir });
    const { loaded, issues } = await registry.loadFromDirectory();
    expect(issues).toEqual([]);
    expect(loaded.map((a) => a.id)).toEqual(["zephyr-9-json"]);

    const adapter = registry.require("zephyr-9-json");
    const desc = await adapter.describe();
    expect(desc.models[0]?.id).toBe("zephyr-ultra-99");

    const observed = await adapter.observe!.observe({ path: logFile });
    expect(observed.events).toHaveLength(2);
    expect(observed.events[0]!.kind).toBe("user");
    expect(observed.events[1]!.kind).toBe("other");
    expect(observed.events[1]!.nativeType).toBe("quantum_checkpoint");

    const decided = await adapter.resolveDecision(
      { id: "p1", sessionId: "s1", title: "Run tool" },
      () => "allow_once",
    );
    expect(decided.request.nativeLabels?.allow_once).toBe("Grant Pulse");
    expect(decided.outcome.decision).toBe("allow_once");
  });
});
