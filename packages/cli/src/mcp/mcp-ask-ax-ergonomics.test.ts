import { testRunContract } from "../test-run-contract.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { normalizeScoutRuntimeModel, type ScoutFallbackRunReport } from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

import {
  assertBrokerNodeCapability,
  BrokerTransientError,
  BrokerVersionSkewError,
  classifyErrorOrigin,
  isBrokerTransientFailure,
  isCallerInputError,
  isSecurityOrPolicyError,
} from "../lib/core/broker/broker-capability.ts";
import { askRuntimeWithRetry } from "../lib/core/broker/ask-runtime-retry.ts";
import type { ScoutAskCommand } from "../lib/core/broker/ask-types.ts";
import {
  buildDirectHarnessCommand,
  executeDirectHarnessFallback,
  resolveDirectFallbackTarget,
  resolveDirectHarnessFallbackPlan,
  type DirectHarnessCommandSpec,
  type DirectHarnessRunOutput,
} from "../lib/core/broker/direct-fallback.ts";
import { ScoutFlightWaitError } from "@openscout/runtime/client";
import { MAX_MCP_PROMPT_FILE_BYTES, readMcpPromptFile, resolveMcpPromptBody } from "../lib/core/input-file.ts";
import { parseAskCommandOptions } from "../cli/options.ts";
import { runAskWithOptions } from "../cli/commands/ask.ts";
import { parseWaitCommandOptions } from "../cli/commands/wait.ts";
import type { ScoutFlightRecord } from "../lib/core/broker/transport.ts";
import { waitForFlightForMcp } from "./helpers.ts";
import type { ScoutMcpDependencies } from "./schemas.ts";
import { createScoutMcpServer } from "./scout-mcp.ts";

type TestMcpDependencies = NonNullable<NonNullable<Parameters<typeof createScoutMcpServer>[0]>["dependencies"]>;

const tempDirs: string[] = [];
const noRetry = { windowMs: 0, absentWindowMs: 0 };

function makeTempDir(prefix = "openscout-ax-ergo-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function connectMcp(
  dependencies: Partial<TestMcpDependencies>,
  options: { defaultCurrentDirectory?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const server = createScoutMcpServer({
    defaultCurrentDirectory: options.defaultCurrentDirectory ?? "/tmp",
    env: {
      OPENSCOUT_MCP_ENABLE_NOTIFICATIONS: "0",
      ...(options.env ?? {}),
    },
    dependencies: {
      resolveSenderId: async () => "operator.main",
      resolveBrokerUrl: () => "http://127.0.0.1:43110",
      runtimeRetry: noRetry,
      getFlight: async () => null,
      getInvocationLifecycle: async () => null,
      waitForFlight: async () => {
        throw new Error("unexpected waitForFlight");
      },
      ...dependencies,
    } as Partial<TestMcpDependencies>,
  });
  const client = new Client({ name: "ax-ergo-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

test("MCP ask and work_start reject invalid contracts before dispatch and forward valid contracts", async () => {
  const sent: unknown[] = [];
  const { client, close } = await connectMcp({
    scoutAskHandler: async command => {
      sent.push(command);
      return { ok: true, state: "queued", ids: { flightId: "flt", workId: "work" }, delivery: "none" };
    },
    startWorkPlan: async (_url, spec) => {
      sent.push(spec);
      return { workers: [], topology: { kind: "swarm" }, workId: "root", mode: "panel" } as never;
    },
  });
  try {
    for (const name of ["ask", "work_start"]) {
      const contract = testRunContract();
      const payload = name === "ask" ? { to: "id:agent-1", body: "Check" } : { brief: "Check" };
      const invoke = (runContract: unknown) => client.callTool({ name, arguments: { ...payload, runContract } });
      const count = sent.length;
      expect((await invoke({ ...contract, doneWhen: [] })).isError).toBe(true);
      expect(sent).toHaveLength(count);
      expect((await invoke(contract)).isError).toBeFalsy();
      expect(sent.at(-1)).toMatchObject({ runContract: contract });
    }
  } finally { await close(); }
});

test("MCP work_start takes a watcher setup by name or with changes, and shows it in the preview", async () => {
  const sent: Array<{ watch?: unknown }> = [];
  const { client, close } = await connectMcp({
    startWorkPlan: async (_url, spec) => {
      sent.push(spec);
      return {
        workers: [], topology: { kind: "swarm" }, workId: "root", mode: "panel", dryRun: true,
        watch: { setup: "design", every: "4h", runtime: "claude/opus", session: "fresh", executionMode: "work", paths: [], anchors: ["STORY.md"], assignmentId: null },
      } as never;
    },
  });
  try {
    await client.callTool({ name: "work_start", arguments: { brief: "Ship", watch: "watcher", dryRun: true } });
    const watch = { setup: "design", every: "4h", anchors: ["STORY.md"] };
    const result = await client.callTool({ name: "work_start", arguments: { brief: "Ship", watch, dryRun: true } });
    expect(sent.map((spec) => spec.watch)).toEqual(["watcher", watch]);
    expect(JSON.stringify(result.content)).toContain("design · every 4h · claude/opus");
  } finally { await close(); }
});

test("MCP work_start says in text and in data who should answer each worker", async () => {
  const route = { harness: "claude", harnessLabel: "Claude Code", model: "claude-opus-5-6", pinned: true, account: "Claude Max plan", availability: "not_verified", detail: "Scout has no list of the models this Claude Code account can use." };
  const { client, close } = await connectMcp({
    startWorkPlan: async () => ({
      workers: [{ index: 0, label: "opus", raw: "opus", state: "planned", route }],
      topology: { kind: "swarm" }, workId: "root", mode: "panel", dryRun: true,
    }) as never,
  });
  try {
    const result = await client.callTool({ name: "work_start", arguments: { brief: "Ship", workers: ["opus"], dryRun: true } });
    expect((result.structuredContent as any).workers[0].route).toEqual(route);
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain([
      "     model     claude-opus-5-6", "     harness   Claude Code", "     account   Claude Max plan",
      "     available not verified. Scout has no list of the models this Claude Code account can use.",
    ].join("\n"));
  } finally { await close(); }
});

describe("Part 1: MCP promptFile support and scratch-safe brief loading", () => {
  test("MCP ask and reply accept absolute promptFile paths outside repo (e.g. scratch/tmp) with 200-line briefs", async () => {
    const scratchDir = makeTempDir("openscout-scratch-");
    const longBrief = Array.from({ length: 200 }, (_, i) => `Line ${i + 1}: surgical review requirement`).join("\n");
    const briefPath = join(scratchDir, "brief.md");
    writeFileSync(briefPath, `\uFEFF${longBrief}`, "utf8");

    const replyPath = join(scratchDir, "reply.md");
    writeFileSync(replyPath, "Completed review from file.", "utf8");

    const capturedBodies: string[] = [];
    const capturedReplies: string[] = [];

    const { client, close } = await connectMcp({
      scoutAskHandler: async (cmd) => {
        capturedBodies.push(cmd.body);
        return {
          ok: true,
          state: "queued",
          ids: { targetAgentId: "codex.main", flightId: "flt-brief-1", invocationId: "inv-brief-1" },
          delivery: "none",
        };
      },
      replyTask: async (input) => {
        capturedReplies.push(input.body);
        return { ok: true, message: { id: "msg-reply-1", body: input.body, metadata: { completionReply: {
          invocationId: "inv-1", flightId: "flt-1", revision: 0, kind: "blocked", held: "final",
          waitingOn: { kind: "permission", summary: "Awaiting permission", requestRef: "permission-1" },
        } } } };
      },
    });

    try {
      const askRes = await client.callTool({
        name: "ask",
        arguments: { to: "codex", promptFile: briefPath },
      });
      expect(askRes.isError).toBeFalsy();
      expect(capturedBodies).toEqual([longBrief]);

      const replyRes = await client.callTool({
        name: "reply",
        arguments: { ref: "ref:abc123", promptFile: replyPath },
      });
      expect(replyRes.isError).toBeFalsy();
      expect(capturedReplies).toEqual(["Completed review from file."]);
      expect(replyRes.content).toMatchObject([{ type: "text", text: "Blocked on permission. The task remains open." }]);
      expect(replyRes.structuredContent).toMatchObject({ message: { id: "msg-reply-1", body: capturedReplies[0] } });
    } finally {
      await close();
    }
  });

  test("promptFile rejects relative paths, missing files, symlinks, binary files, >512KiB files, and conflicting body+promptFile with caller_input origin", async () => {
    const dir = makeTempDir();
    const realFile = join(dir, "real.md");
    writeFileSync(realFile, "hello brief", "utf8");
    const linkFile = join(dir, "link.md");
    symlinkSync(realFile, linkFile);
    const binaryFile = join(dir, "bin.dat");
    writeFileSync(binaryFile, Buffer.from([0x61, 0x00, 0x62]));
    const emptyFile = join(dir, "empty.md");
    writeFileSync(emptyFile, "   \n\t ", "utf8");
    const hugeFile = join(dir, "huge.md");
    writeFileSync(hugeFile, "x".repeat(MAX_MCP_PROMPT_FILE_BYTES + 16), "utf8");

    await expect(readMcpPromptFile("relative/brief.md")).rejects.toThrow("origin=caller_input");
    await expect(readMcpPromptFile(join(dir, "missing.md"))).rejects.toThrow("origin=caller_input");
    await expect(readMcpPromptFile(linkFile)).rejects.toThrow("not a symlink");
    await expect(readMcpPromptFile(binaryFile)).rejects.toThrow("not binary");
    await expect(readMcpPromptFile(emptyFile)).rejects.toThrow("empty");
    await expect(readMcpPromptFile(hugeFile)).rejects.toThrow(`max ${MAX_MCP_PROMPT_FILE_BYTES}`);

    await expect(resolveMcpPromptBody({ body: "inline", promptFile: realFile })).rejects.toThrow("not both");
    await expect(resolveMcpPromptBody({})).rejects.toThrow("requires either body or promptFile");
  });
});

async function catchError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject");
}

describe("Part 2: Transient broker unavailability vs genuine version skew", () => {
  test("classifies ECONNREFUSED, HTTP 503, AbortError, and malformed /v1/node as retryable BrokerTransientError (never 'upgrade the runtime')", async () => {
    const connRefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:43110"), { code: "ECONNREFUSED" });
    const err1 = await catchError(() =>
      assertBrokerNodeCapability({
        baseUrl: "http://127.0.0.1:43110",
        readNode: async () => { throw connRefused; },
        capability: "ask-reply/1",
        actionLabel: "asking",
      }),
    );
    expect(err1).toBeInstanceOf(BrokerTransientError);
    expect((err1 as BrokerTransientError).retryable).toBe(true);
    expect((err1 as BrokerTransientError).errorOrigin).toBe("scout_transport");
    expect((err1 as Error).message).toContain("retryable");
    expect((err1 as Error).message).not.toContain("upgrade the runtime");

    const http503 = new ScoutBrokerHttpError(503, "/v1/node", "Service Unavailable");
    const err2 = await catchError(() =>
      assertBrokerNodeCapability({
        baseUrl: "http://127.0.0.1:43110",
        readNode: async () => { throw http503; },
        capability: "ask-reply/1",
        actionLabel: "asking",
      }),
    );
    expect(err2).toBeInstanceOf(BrokerTransientError);
    expect((err2 as BrokerTransientError).retryable).toBe(true);
    expect((err2 as BrokerTransientError).errorOrigin).toBe("scout_transport");

    // Malformed /v1/node missing capabilities array (e.g. restarting/wrong route)
    const err3 = await catchError(() =>
      assertBrokerNodeCapability({
        baseUrl: "http://127.0.0.1:43110",
        readNode: async () => ({ id: "node-1" }),
        capability: "ask-reply/1",
        actionLabel: "asking",
      }),
    );
    expect(err3).toBeInstanceOf(BrokerTransientError);
    expect((err3 as BrokerTransientError).reason).toBe("malformed_node");
    expect((err3 as BrokerTransientError).retryable).toBe(true);
    expect((err3 as Error).message).not.toContain("upgrade the runtime");
  });

  test("throws BrokerVersionSkewError ONLY when HTTP 200 /v1/node is a valid NodeDefinition omitting the capability", async () => {
    const err = await catchError(() =>
      assertBrokerNodeCapability({
        baseUrl: "http://127.0.0.1:43110",
        readNode: async () => ({ id: "node-1", capabilities: [] }),
        capability: "ask-reply/1",
        actionLabel: "asking",
      }),
    );
    expect(err).toBeInstanceOf(BrokerVersionSkewError);
    expect((err as BrokerVersionSkewError).retryable).toBe(false);
    expect((err as BrokerVersionSkewError).errorOrigin).toBe("scout_version");
    expect((err as Error).message).toContain("Broker requires ask-reply/1; upgrade the runtime before asking");
    expect((err as Error).message).toContain("origin=scout_version");
  });
});

describe("Part 3: Zero-polling reactive wakeup ergonomics & MCP progress notifications", () => {
  test("ask and pending wait return waitCommand + waitHint, and wait emits MCP notifications/progress", async () => {
    const progressEvents: Array<{ progressToken: unknown; progress: number; total?: number; message?: string }> = [];

    const { client, close } = await connectMcp({
      progressHeartbeatMs: 20,
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: { targetAgentId: "codex.main", flightId: "flt-long-1", invocationId: "inv-long-1" },
        delivery: "none",
      }),
      getFlight: async () => ({
        id: "flt-long-1",
        invocationId: "inv-long-1",
        requesterId: "operator.main",
        targetAgentId: "codex.main",
        state: "running",
        summary: "Working on deep review...",
      }),
      waitForFlight: async () => {
        await new Promise((r) => setTimeout(r, 75));
        throw new ScoutFlightWaitError({
          kind: "timeout",
          message: "Timed out waiting for flight flt-long-1.",
          flightId: "flt-long-1",
          originalFlightId: "flt-long-1",
          invocationId: "inv-long-1",
          flight: {
            id: "flt-long-1",
            invocationId: "inv-long-1",
            requesterId: "operator.main",
            targetAgentId: "codex.main",
            state: "running",
            summary: "Working on deep review...",
          },
        });
      },
    });

    try {
      const askRes = await client.callTool({
        name: "ask",
        arguments: { to: "codex", body: "long review" },
      });
      const askStructured = askRes.structuredContent as Record<string, unknown>;
      expect(askStructured.waitCommand).toBe("scout wait flt-long-1 --timeout 1800");
      expect(String(askStructured.waitHint)).toContain("scout wait flt-long-1 --timeout 1800");

      const waitRes = await client.callTool(
        {
          name: "wait",
          arguments: { flightId: "flt-long-1", timeoutSeconds: 1 },
        },
        undefined,
        {
          onprogress: (progress) => {
            progressEvents.push({
              progressToken: "received",
              progress: progress.progress,
              total: progress.total,
              message: progress.message,
            });
          },
        },
      );
      const waitStructured = waitRes.structuredContent as Record<string, unknown>;
      const waitText = (waitRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(waitStructured.waitCommand).toBe("scout wait flt-long-1 --timeout 1800");
      expect(String(waitStructured.waitHint)).toContain("scout wait flt-long-1 --timeout 1800");
      expect(waitText).toContain("Flight flt-long-1 is still running.");
      expect(waitText).toContain("scout wait flt-long-1 --timeout 1800");
      expect(progressEvents.length).toBeGreaterThanOrEqual(1);
    } finally {
      await close();
    }
  });

  test("a replaced placeholder keeps its own state but never reads as a failed ask", async () => {
    const placeholder = {
      id: "flt-placeholder", invocationId: "inv-moved", requesterId: "operator.main", targetAgentId: "codex.main",
      state: "cancelled", summary: "Superseded by flight flt-worker.", metadata: { supersededByFlightId: "flt-worker" },
    };
    const { client, close } = await connectMcp({
      getFlight: async () => placeholder,
      waitForFlight: async () => {
        throw new ScoutFlightWaitError({
          kind: "timeout", message: "Timed out waiting for flight flt-placeholder.",
          flightId: "flt-placeholder", originalFlightId: "flt-placeholder", invocationId: "inv-moved", flight: placeholder,
        });
      },
    });
    try {
      for (const [name, waitStatus] of [["flight_get", "not_requested"], ["wait", "pending"]] as const) {
        const result = await client.callTool({ name, arguments: { flightId: "flt-placeholder" } });
        expect(result.structuredContent).toMatchObject({
          waitStatus, supersededByFlightId: "flt-worker", flight: { id: "flt-placeholder", state: "cancelled" },
          waitCommand: "scout wait flt-placeholder --timeout 1800",
        });
        expect(result.structuredContent).not.toHaveProperty("errorOrigin");
        expect((result.content as Array<{ text: string }>)[0]?.text).toContain("Do not send the ask again.");
      }
    } finally {
      await close();
    }
  });

  test("an inline ask is acknowledged by the flight that replaced its placeholder", async () => {
    const base = { invocationId: "inv-moved", requesterId: "operator.main", targetAgentId: "codex.main" };
    const records: Record<string, ScoutFlightRecord> = {
      "flt-placeholder": { ...base, id: "flt-placeholder", state: "cancelled", metadata: { supersededByFlightId: "flt-worker" } },
      "inv-moved": { ...base, id: "flt-worker", state: "running" },
    };
    const result = await waitForFlightForMcp({
      deps: { getFlight: async (_baseUrl: string, id: string) => records[id] ?? null } as unknown as ScoutMcpDependencies,
      brokerUrl: "https://broker.test",
      flight: { ...base, id: "flt-placeholder", state: "queued" },
      timeoutSeconds: 5,
    });
    expect(result).toMatchObject({ waitStatus: "acknowledged", flight: { id: "flt-worker" } });
  });

  test("scout wait CLI accepts --timeout 0 (unbounded SSE) and --timeout 1800", () => {
    expect(parseWaitCommandOptions(["flt-long-1", "--timeout", "0"])).toEqual({
      command: "wait",
      ref: "flt-long-1",
      timeoutSeconds: 0,
    });
    expect(parseWaitCommandOptions(["flt-long-1", "--timeout", "1800"])).toEqual({
      command: "wait",
      ref: "flt-long-1",
      timeoutSeconds: 1800,
    });
    expect(() => parseWaitCommandOptions(["flt-long-1", "--timeout", "-5"])).toThrow("non-negative");
  });
});

describe("Part 4 & Part 5: Direct local harness fallback and explicit error origin attribution", () => {
  test("buildDirectHarnessCommand preserves safe defaults (no bypass flags) and pipes long briefs via stdin", () => {
    const prompt = Array.from({ length: 220 }, (_, i) => `Brief line ${i + 1}`).join("\n");
    const claude = buildDirectHarnessCommand({
      harness: "claude",
      prompt,
      model: "claude-opus-4-6",
      projectPath: "/tmp/repo",
    });
    expect(claude.args).toEqual(["-p", "--output-format", "text", "--model", "claude-opus-4-6"]);
    expect(claude.args.join(" ")).not.toContain("dangerously");
    expect(claude.stdinText).toBe(prompt);

    const codex = buildDirectHarnessCommand({
      harness: "codex",
      prompt,
      model: "gpt-5.4",
      projectPath: "/tmp/repo",
    });
    expect(codex.args).toEqual(["exec", "--model", "gpt-5.4", "-"]);
    expect(codex.args.join(" ")).not.toContain("bypass");
    expect(codex.args.join(" ")).not.toContain("never");
    expect(codex.stdinText).toBe(prompt);
  });

  test("a broker failure never starts a local harness by default", () => {
    const error = new Error("Scout broker socket does not exist: /tmp/absent.sock");
    expect(resolveDirectHarnessFallbackPlan({
      env: {}, error, runtimeProfile: "opus", projectPath: makeTempDir(),
    })).toBeNull();
  });

  test("MCP ask explicitly opts in to fallback to direct local harness on ECONNREFUSED with 200-line promptFile and persists local receipt", async () => {
    const dir = makeTempDir();
    const controlHome = join(dir, "control-home");
    const briefPath = join(dir, "long-brief.md");
    const longBrief = Array.from({ length: 200 }, (_, i) => `Requirement ${i + 1}`).join("\n");
    writeFileSync(briefPath, longBrief, "utf8");

    const invokedSpecs: DirectHarnessCommandSpec[] = [];
    const { client, close } = await connectMcp(
      {
        scoutAskHandler: async () => {
          throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:43110"), { code: "ECONNREFUSED" });
        },
        directFallbackRunner: async (spec) => {
          invokedSpecs.push(spec);
          return {
            stdout: "Direct fallback review: all checks pass.\n",
            stderr: "",
            exitCode: 0,
          };
        },
      },
      {
        defaultCurrentDirectory: dir,
        env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: controlHome },
      },
    );

    try {
      const res = await client.callTool({
        name: "ask",
        arguments: {
          projectPath: dir,
          harness: "codex",
          model: "gpt-5.4",
          promptFile: briefPath,
        },
      });
      expect(res.isError).toBeFalsy();
      expect(invokedSpecs).toHaveLength(1);
      expect(invokedSpecs[0]!.harness).toBe("codex");
      expect(invokedSpecs[0]!.stdinText).toBe(longBrief);
      expect(invokedSpecs[0]!.cwd).toBe(dir);

      const structured = res.structuredContent as Record<string, unknown>;
      expect(structured.ok).toBe(true);
      expect(structured.mode).toBe("direct_fallback");
      expect(structured.fallbackReason).toBe("ECONNREFUSED");
      expect(structured.harness).toBe("codex");
      expect(structured.model).toBe("gpt-5.4");
      expect(structured.reply).toBe("Direct fallback review: all checks pass.");
      expect(structured.exitCode).toBe(0);
      expect(typeof structured.receiptPath).toBe("string");

      const persisted = JSON.parse(readFileSync(structured.receiptPath as string, "utf8")) as Record<string, unknown>;
      expect(persisted).toMatchObject({
        schemaVersion: 2,
        mode: "direct_fallback",
        run: { requesterId: "operator.main", body: longBrief, harness: "codex", ok: true, output: "Direct fallback review: all checks pass." },
      });
      expect(persisted.running).toBeUndefined();
      expect(statSync(structured.receiptPath as string).mode & 0o777).toBe(0o600);
    } finally {
      await close();
    }
  });

  test("a fallback run is reported with its request, session and error, even when the harness never starts", async () => {
    const dir = makeTempDir();
    const plan = { harness: "codex" as const, requestedModel: "astra", model: "gpt-6-astra", projectPath: dir, fallbackReason: "ECONNRESET" };
    const sessionId = "01a00000-0000-7000-8000-000000000001";
    const reported: ScoutFallbackRunReport[] = [];
    const record = { invocationId: "inv-1", flightId: "flt-1", messageId: "msg-1", conversationId: "cnv-1", targetAgentId: "run-1", state: "failed" as const, recorded: true };
    const execute = (runner: () => Promise<DirectHarnessRunOutput>, reachable: boolean) => executeDirectHarnessFallback({
      plan, prompt: "Review the patch.", requestId: "req-1", requesterId: "reviewer", env: { OPENSCOUT_CONTROL_HOME: dir }, logStderr: () => {}, runner,
      report: async (run) => { reported.push(run); if (!reachable) throw new Error("runtime is away"); return record; },
    });
    const receiptAt = (path?: string) => JSON.parse(readFileSync(path!, "utf8"));

    const refused = await execute(async () => ({
      stdout: "", exitCode: 1,
      stderr: `session id: ${sessionId}\n--------\nuser\nReview the patch.\nERROR: {"type":"error","status":400,"error":{"message":"The 'astra' model is not supported."}}\n`,
    }), true);
    expect(refused).toMatchObject({ ok: false, exitCode: 1, nativeSessionId: sessionId, recorded: record });
    expect(reported[0]).toMatchObject({
      requestId: "req-1", requesterId: "reviewer", body: "Review the patch.", projectPath: dir, requestedModel: "astra", model: "gpt-6-astra",
      nativeSessionId: sessionId, ok: false, exitCode: 1, error: "The 'astra' model is not supported.", fallbackReason: "ECONNRESET",
    });
    expect(receiptAt(refused.receiptPath).imported).toMatchObject({ invocationId: "inv-1" });

    const missing = await execute(async () => { throw new Error("spawn codex ENOENT"); }, false);
    expect(missing).toMatchObject({ ok: false, exitCode: null, stderr: "spawn codex ENOENT" });
    expect(missing.recorded).toBeUndefined();
    expect(receiptAt(missing.receiptPath)).toMatchObject({ run: { ok: false, error: "spawn codex ENOENT" } });
    expect(receiptAt(missing.receiptPath).imported).toBeUndefined();
  });

  test("CLI scout ask opts in to fallback on HTTP 503 and respects --no-direct-fallback", async () => {
    const dir = makeTempDir();
    const controlHome = join(dir, "control-home");
    const briefPath = join(dir, "cli-brief.md");
    writeFileSync(briefPath, "Audit the worker patch cleanly.", "utf8");

    const stderrLines: string[] = [];
    let writtenValue: unknown;
    const context = {
      env: { ...process.env, OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: controlHome },
      cwd: dir,
      stderr: (line: string) => stderrLines.push(line),
      output: {
        writeValue: (value: unknown) => { writtenValue = value; },
        writeText: () => {},
      },
    } as never;

    const opts = parseAskCommandOptions(
      ["--project", dir, "--harness", "claude", "--model", "claude-opus-4-6", "--prompt-file", briefPath],
      dir,
    );
    await runAskWithOptions(context, opts, {
      askHandler: async () => {
        throw new ScoutBrokerHttpError(503, "/v1/deliver", "Service Unavailable");
      },
      runtimeRetry: noRetry,
      directFallbackRunner: async (spec) => {
        expect(spec.harness).toBe("claude");
        expect(spec.stdinText).toBe("Audit the worker patch cleanly.");
        return { stdout: "CLI direct fallback reply.", stderr: "", exitCode: 0 };
      },
    });

    expect(writtenValue).toMatchObject({
      ok: true,
      mode: "direct_fallback",
      harness: "claude",
      model: "claude-opus-4-6",
      reply: "CLI direct fallback reply.",
      exitCode: 0,
    });
    expect(stderrLines.some((l) => l.includes("fell back to direct local claude execution"))).toBe(true);

    // With --no-direct-fallback, transient error MUST NOT trigger fallback
    let fallbackCalled = false;
    const noFallbackOpts = parseAskCommandOptions(
      ["--project", dir, "--harness", "claude", "--no-direct-fallback", "strict broker check"],
      dir,
    );
    await expect(
      runAskWithOptions(context, noFallbackOpts, {
        askHandler: async () => {
          throw new ScoutBrokerHttpError(503, "/v1/deliver", "Service Unavailable");
        },
        directFallbackRunner: async () => {
          fallbackCalled = true;
          return { stdout: "should not run", stderr: "", exitCode: 0 };
        },
      }),
    ).rejects.toThrow("503");
    expect(fallbackCalled).toBe(false);
  });

  test("a dropped connection retries the same request and returns the runtime's receipt", async () => {
    const dir = makeTempDir();
    const commands: ScoutAskCommand[] = [];
    let launched = 0;
    const askHandler = async (command: ScoutAskCommand) => {
      commands.push(command);
      if (commands.length % 3 !== 0) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      return { ok: true, state: "queued" as const, ids: { flightId: "flt-original", invocationId: "inv-original" } };
    };
    const directFallbackRunner = async () => { launched += 1; return { stdout: "", stderr: "", exitCode: 0 }; };
    const runtimeRetry = { sleep: async () => {} };
    let written: unknown;
    const context = { cwd: dir, env: {}, stderr: () => {}, output: { writeValue: (value: unknown) => { written = value; } } } as never;
    const { client, close } = await connectMcp(
      { scoutAskHandler: askHandler, directFallbackRunner, runtimeRetry },
      { defaultCurrentDirectory: dir },
    );
    try {
      const viaMcp = await client.callTool({ name: "ask", arguments: { projectPath: dir, harness: "codex", body: "Review" } });
      await runAskWithOptions(context, parseAskCommandOptions(["--project", dir, "--harness", "codex", "--as", "reviewer", "--reply-mode", "none", "Review"], dir),
        { askHandler, directFallbackRunner, runtimeRetry });
      expect(viaMcp.structuredContent).toMatchObject({ ok: true, ids: { flightId: "flt-original" } });
      expect(written).toMatchObject({ receipt: { ids: { flightId: "flt-original" } } });
      expect(commands).toHaveLength(6);
      for (const three of [commands.slice(0, 3), commands.slice(3)]) {
        expect(three[1]).toEqual(three[0]!);
        expect(three[2]).toEqual(three[0]!);
        expect(three[0]!.requestId).toBeTruthy();
      }
      expect(launched).toBe(0);
    } finally {
      await close();
    }
  });

  test("retries end within a bounded time, sooner when nothing listens, and at once on a refusal", async () => {
    const run = async (errors: Error[]) => {
      let clock = 0;
      let asks = 0;
      const outcome = await askRuntimeWithRetry({
        ask: async () => { throw errors[Math.min(asks++, errors.length - 1)]!; },
        baseUrl: () => "http://127.0.0.1:43110",
        canRetry: (error) => !isCallerInputError(error),
        retry: { now: () => clock, sleep: async (ms) => { clock += ms; } },
      });
      return { clock, asks, failure: outcome.failure };
    };
    const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const unknownOutcome = new ScoutBrokerHttpError(400, "/v1/deliver", "request_outcome_unknown");

    const stalled = await run([reset]);
    expect(stalled.clock).toBeGreaterThan(9_000);
    expect(stalled.clock).toBeLessThanOrEqual(12_000);
    expect((await run([refused])).clock).toBeLessThanOrEqual(3_000);
    // A dropped connection, then nothing listening: the runtime is restarting.
    expect((await run([reset, refused])).clock).toBeGreaterThan(9_000);
    expect(await run([reset, unknownOutcome])).toMatchObject({ asks: 2, failure: unknownOutcome });
    expect((await run([new ScoutBrokerHttpError(500, "/v1/deliver", "broken")])).asks).toBe(1);
  });

  test("the fallback passes the model id the runtime would resolve", () => {
    const error = Object.assign(new Error("reset"), { code: "ECONNRESET" });
    const plan = resolveDirectHarnessFallbackPlan({ error, model: "astra", projectPath: "/tmp/repo", env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" } });
    expect(plan).toMatchObject({ harness: "codex", requestedModel: "astra", model: "gpt-6-astra" });
    expect(buildDirectHarnessCommand({ ...plan!, prompt: "Review", env: {} }).args)
      .toEqual(["exec", "--model", "gpt-6-astra", "-"]);
  });

  test("CLI and MCP keep exact session asks on that session when the runtime fails", async () => {
    const dir = makeTempDir();
    const env = { OPENSCOUT_CONTROL_HOME: dir, OPENSCOUT_DIRECT_FALLBACK_HARNESS: "codex" };
    const id = "019251b8-10cf-7abc-a123-000000000001";
    const targets: string[] = [];
    const askHandler = async ({ to }: { to?: string }) => {
      targets.push(to ?? "");
      throw new ScoutBrokerHttpError(503, "/v1/deliver", "Service Unavailable");
    };
    const launches: DirectHarnessCommandSpec[] = [];
    const directFallbackRunner = async (spec: DirectHarnessCommandSpec) => {
      launches.push(spec);
      return { stdout: "unexpected fresh session", stderr: "", exitCode: 0 };
    };
    const context = { cwd: dir, env, stderr: () => {}, output: { writeValue: () => {} } } as never;
    const options = parseAskCommandOptions(["--to", id, "--harness", "codex", "Continue"], dir);
    const cli = await runAskWithOptions(context, options, { askHandler, directFallbackRunner }).catch(error => error);
    const { client, close } = await connectMcp(
      { scoutAskHandler: askHandler, directFallbackRunner },
      { defaultCurrentDirectory: dir, env },
    );
    try {
      const errors = [];
      for (const target of [{ to: id }, { to: `session:${id}` }, { targetSessionId: id }]) {
        const result = await client.callTool({ name: "ask", arguments: { ...target, body: "Continue" } });
        errors.push(result.isError);
      }
      expect(targets).toEqual(Array(4).fill(`session:${id}`));
      expect(launches).toHaveLength(0);
      expect(cli).toBeInstanceOf(ScoutBrokerHttpError);
      expect(errors).toEqual([true, true, true]);
    } finally {
      await close();
    }
  });

  test("semantic 400/403 errors and remote --on asks NEVER trigger direct fallback and carry explicit errorOrigin", async () => {
    const dir = makeTempDir();
    const http400 = new ScoutBrokerHttpError(400, "/v1/deliver", "Unknown target");
    const http403 = new ScoutBrokerHttpError(403, "/v1/deliver", "Policy denied");

    expect(isBrokerTransientFailure(http400)).toBe(false);
    expect(isBrokerTransientFailure(http403)).toBe(false);
    expect(classifyErrorOrigin(http400)).toEqual({ errorOrigin: "caller_input", retryable: false });
    expect(classifyErrorOrigin(http403)).toEqual({ errorOrigin: "caller_input", retryable: false });

    expect(
      resolveDirectHarnessFallbackPlan({
        env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
        error: http400,
        harness: "codex",
        projectPath: dir,
      }),
    ).toBeNull();

    // Remote --on host NEVER triggers local fallback even on ECONNREFUSED
    expect(
      resolveDirectHarnessFallbackPlan({
        env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
        error: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        host: "build-box",
        harness: "codex",
        projectPath: "/remote/repo",
      }),
    ).toBeNull();

    // Target-harness failure on inline ask carries origin=target_harness and never blames Scout
    const { client, close } = await connectMcp({
      scoutAskHandler: async () => ({
        ok: true,
        state: "queued",
        ids: { targetAgentId: "codex.main", flightId: "flt-model-err", invocationId: "inv-model-err" },
      }),
      waitForFlight: async () => {
        throw new ScoutFlightWaitError({
          kind: "terminal_failure",
          message: "Model quota exceeded",
          flightId: "flt-model-err",
          originalFlightId: "flt-model-err",
          invocationId: "inv-model-err",
          flight: {
            id: "flt-model-err",
            invocationId: "inv-model-err",
            requesterId: "operator.main",
            targetAgentId: "codex.main",
            state: "failed",
            error: "Model quota exceeded",
          },
        });
      },
    });

    try {
      const failedInline = await client.callTool({
        name: "ask",
        arguments: { to: "codex", body: "check", replyMode: "inline" },
      });
      const structured = failedInline.structuredContent as Record<string, unknown>;
      const text = (failedInline.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(structured.errorOrigin).toBe("target_harness");
      expect(structured.retryable).toBe(false);
      expect(text).toContain("origin=target_harness; Scout routing succeeded");
      expect(text).not.toContain("Scout failed");
    } finally {
      await close();
    }

    // Caller-input invalid request on MCP ask carries origin=caller_input
    const { client: client2, close: close2 } = await connectMcp({
      scoutAskHandler: async () => {
        throw new Error("should not run");
      },
    });
    try {
      const invalidRes = await client2.callTool({
        name: "ask",
        arguments: { projectPath: dir, runtime: "codex/gpt-5.4", harness: "claude", body: "conflicting runtime" },
      });
      const structured = invalidRes.structuredContent as Record<string, unknown>;
      const text = (invalidRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      expect(structured.errorOrigin).toBe("caller_input");
      expect(structured.retryable).toBe(false);
      expect(text).toContain("origin=caller_input; Scout broker is healthy");
    } finally {
      await close2();
    }
  });

  test("grok, kimi, and fable profiles fall back cleanly to safe local CLI commands (with temp prompt cleanup)", async () => {
    const dir = makeTempDir();
    const controlHome = join(dir, "control-home");

    expect(resolveDirectFallbackTarget({ runtimeProfile: "fable" })).toEqual({ harness: "claude", model: "fable" });
    expect(resolveDirectFallbackTarget({ runtimeProfile: "opus" })).toEqual({ harness: "claude", model: "opus" });
    expect(resolveDirectFallbackTarget({ runtimeProfile: "grok" })).toEqual({ harness: "grok" });
    expect(resolveDirectFallbackTarget({ runtimeProfile: "kimi" })).toEqual({ harness: "kimi" });

    // 1. grok profile via HTTP 500 -> writes temp --prompt-file, zero --always-approve, cleans up temp file
    let observedGrokPromptFile: string | undefined;
    let observedGrokPromptContents = "";
    const grokMcp = await connectMcp(
      {
        scoutAskHandler: async () => {
          throw new ScoutBrokerHttpError(500, "/v1/deliver", "Internal broker error");
        },
        directFallbackRunner: async (spec) => {
          expect(spec.harness).toBe("grok");
          expect(spec.command).toBe("grok");
          expect(spec.args.join(" ")).not.toContain("always-approve");
          expect(spec.args.join(" ")).not.toContain("bypassPermissions");
          const idx = spec.args.indexOf("--prompt-file");
          expect(idx).toBeGreaterThanOrEqual(0);
          observedGrokPromptFile = spec.args[idx + 1];
          observedGrokPromptContents = readFileSync(observedGrokPromptFile!, "utf8");
          return { stdout: "Grok direct fallback answer.", stderr: "", exitCode: 0 };
        },
      },
      { defaultCurrentDirectory: dir, env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: controlHome } },
    );
    try {
      const res = await grokMcp.client.callTool({
        name: "ask",
        arguments: { to: "grok", body: "Audit this diff from grok" },
      });
      const structured = res.structuredContent as Record<string, unknown>;
      expect(structured.ok).toBe(true);
      expect(structured.mode).toBe("direct_fallback");
      expect(structured.harness).toBe("grok");
      expect(structured.fallbackReason).toBe("HTTP 500");
      expect(structured.reply).toBe("Grok direct fallback answer.");
      expect(observedGrokPromptContents).toBe("Audit this diff from grok");
      expect(observedGrokPromptFile && existsSync(observedGrokPromptFile)).toBe(false);
    } finally {
      await grokMcp.close();
    }

    // 2. kimi profile via BrokerVersionSkewError -> runs `kimi -p ... --output-format text`, zero --yolo/--auto
    const kimiMcp = await connectMcp(
      {
        scoutAskHandler: async () => {
          throw new BrokerVersionSkewError("Broker requires ask-reply/1; upgrade the runtime before asking", "ask-reply/1");
        },
        directFallbackRunner: async (spec) => {
          expect(spec.harness).toBe("kimi");
          expect(spec.command).toBe("kimi");
          expect(spec.args).toEqual(["-p", "Review kimi architecture", "--output-format", "text"]);
          expect(spec.args.join(" ")).not.toContain("--yolo");
          expect(spec.args.join(" ")).not.toContain("--auto");
          return { stdout: "Kimi direct fallback answer.", stderr: "", exitCode: 0 };
        },
      },
      { defaultCurrentDirectory: dir, env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: controlHome } },
    );
    try {
      const res = await kimiMcp.client.callTool({
        name: "ask",
        arguments: { to: "kimi", body: "Review kimi architecture" },
      });
      const structured = res.structuredContent as Record<string, unknown>;
      expect(structured.ok).toBe(true);
      expect(structured.mode).toBe("direct_fallback");
      expect(structured.harness).toBe("kimi");
      expect(structured.fallbackReason).toBe("version skew (ask-reply/1)");
      expect(structured.reply).toBe("Kimi direct fallback answer.");
    } finally {
      await kimiMcp.close();
    }

    // 3. fable profile via broker 500 -> runs claude with the model id the runtime resolves
    const fable = normalizeScoutRuntimeModel("claude", "fable");
    const fableModel = fable.ok ? fable.resolved : "";
    expect(fableModel).toStartWith("claude-fable-");
    const fableMcp = await connectMcp(
      {
        scoutAskHandler: async () => {
          throw new ScoutBrokerHttpError(500, "/v1/deliver", "Broker crash");
        },
        directFallbackRunner: async (spec) => {
          expect(spec.harness).toBe("claude");
          expect(spec.args).toEqual(["-p", "--output-format", "text", "--model", fableModel]);
          expect(spec.stdinText).toBe("Draft the spec");
          return { stdout: "Fable direct fallback answer.", stderr: "", exitCode: 0 };
        },
      },
      { defaultCurrentDirectory: dir, env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: controlHome } },
    );
    try {
      const res = await fableMcp.client.callTool({
        name: "ask",
        arguments: { to: "fable", body: "Draft the spec" },
      });
      const structured = res.structuredContent as Record<string, unknown>;
      expect(structured.ok).toBe(true);
      expect(structured.mode).toBe("direct_fallback");
      expect(structured.harness).toBe("claude");
      expect(structured.model).toBe(fableModel);
      expect(structured.reply).toBe("Fable direct fallback answer.");
    } finally {
      await fableMcp.close();
    }
  });

  test("security/auth/policy errors (401, 403, permission_denied) and caller-input errors (400) NEVER trigger direct fallback", () => {
    const dir = makeTempDir();
    const blockedErrors: unknown[] = [
      new ScoutBrokerHttpError(401, "/v1/deliver", "Unauthorized"),
      new ScoutBrokerHttpError(403, "/v1/deliver", "Forbidden"),
      new Error("permission_denied: caller is not allowed to invoke target"),
      new Error("operator_attribution_required: signed operator key missing"),
      new Error("sandbox_violation: host network requested"),
      new Error("prompt file must be a regular file, not a symlink: /tmp/link.md"),
      new ScoutBrokerHttpError(400, "/v1/deliver", "Invalid target payload"),
    ];

    expect(isSecurityOrPolicyError(blockedErrors[0])).toBe(true);
    expect(isSecurityOrPolicyError(blockedErrors[1])).toBe(true);
    expect(isSecurityOrPolicyError(blockedErrors[2])).toBe(true);
    expect(isCallerInputError(blockedErrors[6])).toBe(true);

    for (const error of blockedErrors) {
      expect(
        resolveDirectHarnessFallbackPlan({
          env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
          error,
          runtimeProfile: "grok",
          projectPath: dir,
        }),
      ).toBeNull();
    }

    // Confirm HTTP 500 and BrokerVersionSkewError DO allow direct fallback
    expect(
      resolveDirectHarnessFallbackPlan({
        env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
        error: new ScoutBrokerHttpError(500, "/v1/deliver", "Internal Server Error"),
        runtimeProfile: "grok",
        projectPath: dir,
      }),
    ).toMatchObject({ harness: "grok", fallbackReason: "HTTP 500" });

    expect(
      resolveDirectHarnessFallbackPlan({
        env: { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1" },
        error: new BrokerVersionSkewError("Broker requires ask-reply/1; upgrade the runtime before asking", "ask-reply/1"),
        runtimeProfile: "kimi",
        projectPath: dir,
      }),
    ).toMatchObject({ harness: "kimi", fallbackReason: "version skew (ask-reply/1)" });
  });

  test("CLI and MCP refuse direct fallback when sandbox, workload, placement, or new_worktree constraints cannot be honored", async () => {
    const dir = makeTempDir();
    const env = { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: join(dir, "control-home") };
    let launches = 0;
    const directFallbackRunner = async () => {
      launches += 1;
      return { stdout: "unexpected unbrokered run", stderr: "", exitCode: 0 };
    };
    const askHandler = async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:43110"), { code: "ECONNREFUSED" });
    };
    const context = { cwd: dir, env, stderr: () => {}, output: { writeValue: () => {}, writeText: () => {} } } as never;

    for (const cliArgs of [
      ["--project", dir, "--harness", "codex", "--sandbox", "strict", "Run sandboxed audit"],
      ["--project", dir, "--harness", "codex", "--workload", "nightly-check", "Run workload"],
      ["--project", dir, "--harness", "codex", "--placement", "foreground", "Open interactive session"],
    ]) {
      const opts = parseAskCommandOptions(cliArgs, dir);
      await expect(
        runAskWithOptions(context, opts, { askHandler, directFallbackRunner, runtimeRetry: noRetry }),
      ).rejects.toThrow("ECONNREFUSED");
    }

    const { client, close } = await connectMcp(
      { scoutAskHandler: askHandler, directFallbackRunner, runtimeRetry: noRetry },
      { defaultCurrentDirectory: dir, env },
    );
    try {
      for (const args of [
        { projectPath: dir, harness: "codex", sandbox: "strict", body: "Run sandboxed audit" },
        { projectPath: dir, harness: "codex", workload: "nightly-check", body: "Run workload" },
        { projectPath: dir, harness: "codex", placement: "sandboxed", body: "Run placed" },
        { projectPath: dir, harness: "codex", workspace: "new_worktree", body: "Isolate edits" },
      ]) {
        const res = await client.callTool({ name: "ask", arguments: args });
        expect(res.isError).toBe(true);
      }
      expect(launches).toBe(0);
    } finally {
      await close();
    }
  });

  test("accepted-then-disconnected asks recover via request-receipts or fail with requestId instead of launching a second direct run, and MCP wait resolves requestId", async () => {
    const dir = makeTempDir();
    const env = { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: join(dir, "control-home") };
    let fallbackLaunches = 0;
    const directFallbackRunner = async () => {
      fallbackLaunches += 1;
      return { stdout: "duplicate run", stderr: "", exitCode: 0 };
    };
    const disconnectError = () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

    // 1. Disconnected with no confirmed receipt: direct fallback MUST NOT launch and error MUST surface requestId.
    const uncertainMcp = await connectMcp(
      {
        scoutAskHandler: async () => { throw disconnectError(); },
        directFallbackRunner,
        runtimeRetry: noRetry,
        reconcileRequestReceipt: async () => null,
      },
      { defaultCurrentDirectory: dir, env },
    );
    try {
      const res = await uncertainMcp.client.callTool({
        name: "ask",
        arguments: { projectPath: dir, harness: "codex", requestId: "req-uncertain-42", body: "Review once" },
      });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(text).toContain("req-uncertain-42");
      expect(fallbackLaunches).toBe(0);
    } finally {
      await uncertainMcp.close();
    }

    let writtenCli: unknown;
    const cliContext = { cwd: dir, env, stderr: () => {}, output: { writeValue: (v: unknown) => { writtenCli = v; }, writeText: () => {} } } as never;
    const uncertainOpts = parseAskCommandOptions(
      ["--project", dir, "--harness", "codex", "--request-id", "req-cli-uncertain-9", "--reply-mode", "none", "Review once"],
      dir,
    );
    await expect(
      runAskWithOptions(cliContext, uncertainOpts, {
        askHandler: async () => { throw disconnectError(); },
        directFallbackRunner,
        runtimeRetry: noRetry,
        reconcileRequestReceipt: async () => null,
      }),
    ).rejects.toThrow("req-cli-uncertain-9");
    expect(fallbackLaunches).toBe(0);

    // 2. Accepted-then-disconnected: reconcileRequestReceipt returns original accepted flight with zero duplicate launch.
    const recoveredReceipt = {
      ok: true as const,
      state: "queued" as const,
      ids: { flightId: "flt-accepted-77", invocationId: "inv-accepted-77", targetAgentId: "codex.main" },
    };
    await runAskWithOptions(cliContext, uncertainOpts, {
      askHandler: async () => { throw disconnectError(); },
      directFallbackRunner,
      runtimeRetry: noRetry,
      reconcileRequestReceipt: async (reqId) => (reqId === "req-cli-uncertain-9" ? recoveredReceipt : null),
    });
    expect(writtenCli).toMatchObject({ receipt: { ok: true, ids: { flightId: "flt-accepted-77" } } });
    expect(fallbackLaunches).toBe(0);

    // 3. MCP wait resolves caller-supplied requestId through lookupRequestReceipt to the recovered flight.
    const waitedFlightIds: string[] = [];
    const waitMcp = await connectMcp(
      {
        lookupRequestReceipt: async (_baseUrl, input) => (
          input.requestId === "req-uncertain-42"
            ? { state: "done", receipt: recoveredReceipt, flightId: "flt-accepted-77", invocationId: "inv-accepted-77" }
            : { state: "absent" }
        ),
        waitForFlight: async (_baseUrl, flightId) => {
          waitedFlightIds.push(flightId);
          return {
            id: flightId,
            invocationId: "inv-accepted-77",
            requesterId: "operator.main",
            targetAgentId: "codex.main",
            state: "completed",
            output: "Recovered answer",
          };
        },
        getFlight: async () => null,
      },
      { defaultCurrentDirectory: dir, env },
    );
    try {
      const waitRes = await waitMcp.client.callTool({
        name: "wait",
        arguments: { flightId: "req-uncertain-42", timeoutSeconds: 5 },
      });
      expect(waitRes.isError).toBeFalsy();
      expect(waitedFlightIds).toEqual(["flt-accepted-77"]);
      expect((waitRes.structuredContent as Record<string, unknown>).flightId).toBe("flt-accepted-77");
    } finally {
      await waitMcp.close();
    }
  });

  test("definitive retry rejection is never overridden by receipt reconciliation, and explicit requestId retries refuse direct fallback", async () => {
    const dir = makeTempDir();
    const env = { OPENSCOUT_ALLOW_DIRECT_FALLBACK: "1", OPENSCOUT_CONTROL_HOME: join(dir, "control-home") };
    let fallbackLaunches = 0;
    const directFallbackRunner = async () => {
      fallbackLaunches += 1;
      return { stdout: "duplicate unbrokered run", stderr: "", exitCode: 0 };
    };

    // 1. Disconnect on attempt 1, then definitive 409 request_conflict on attempt 2:
    // reconcileReceipt must NOT override the definitive rejection with an earlier receipt.
    let attempts = 0;
    let reconcileCalls = 0;
    const { askRuntimeWithRetry } = await import("../lib/core/broker/ask-runtime-retry.ts");
    const { ScoutBrokerHttpError } = await import("@openscout/runtime/client");
    const conflictOutcome = await askRuntimeWithRetry({
      ask: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        }
        throw new ScoutBrokerHttpError(409, "/v1/deliver", JSON.stringify({ error: "request_conflict" }), "request_conflict");
      },
      baseUrl: () => "http://127.0.0.1:43110",
      canRetry: () => true,
      reconcileReceipt: async () => {
        reconcileCalls += 1;
        return { ok: true, state: "queued", ids: { flightId: "flt-previous-different-body" } };
      },
      retry: { windowMs: 5_000, absentWindowMs: 5_000, sleep: async () => {} },
    });
    expect(attempts).toBe(2);
    expect(reconcileCalls).toBe(0);
    expect(conflictOutcome.receipt).toBeNull();
    expect(conflictOutcome.outcomeUncertain).toBe(false);
    expect(conflictOutcome.failure).toBeInstanceOf(ScoutBrokerHttpError);

    // 2. Explicit --request-id / requestId retry when broker is offline (ECONNREFUSED)
    // refuses direct fallback in both CLI and MCP so an accepted ask is never duplicated.
    const offlineHandler = async () => {
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:43110"), { code: "ECONNREFUSED" });
    };
    const cliContext = { cwd: dir, env, stderr: () => {}, output: { writeValue: () => {}, writeText: () => {} } } as never;
    const retryOpts = parseAskCommandOptions(
      ["--project", dir, "--harness", "codex", "--request-id", "req-explicit-retry-1", "Do not duplicate"],
      dir,
    );
    await expect(
      runAskWithOptions(cliContext, retryOpts, { askHandler: offlineHandler, directFallbackRunner, runtimeRetry: noRetry }),
    ).rejects.toThrow("ECONNREFUSED");

    const { client, close } = await connectMcp(
      { scoutAskHandler: offlineHandler, directFallbackRunner, runtimeRetry: noRetry },
      { defaultCurrentDirectory: dir, env },
    );
    try {
      const mcpRes = await client.callTool({
        name: "ask",
        arguments: { projectPath: dir, harness: "codex", requestId: "req-explicit-retry-2", body: "Do not duplicate" },
      });
      expect(mcpRes.isError).toBe(true);
    } finally {
      await close();
    }
    expect(fallbackLaunches).toBe(0);
  });

  test("MCP wait enables returnOnWaiting and surfaces waitingOn details with pending status", async () => {
    const dir = makeTempDir();
    let observedReturnOnWaiting: boolean | undefined;
    const waitingOn = {
      kind: "auth" as const,
      summary: "Bash: gh auth login",
      requestRef: "permission-auth-9",
      actionUrl: "https://github.com/login/device",
      since: 12345,
    };
    const { client, close } = await connectMcp(
      {
        waitForFlight: async (_baseUrl, flightId, options) => {
          observedReturnOnWaiting = options?.returnOnWaiting;
          return {
            id: flightId,
            invocationId: "inv-wait-mcp",
            requesterId: "operator.main",
            targetAgentId: "claude.main",
            state: "waiting",
            summary: "Waiting on sign-in: Bash: gh auth login",
            waitingOn,
            metadata: { waitingOn, permissionRequestId: "permission-auth-9", permissionVersion: "v-3", permissionSummary: waitingOn.summary,
              permissionDecisions: ["once", "deny"], permissionAuth: true, permissionActionUrl: waitingOn.actionUrl },
          };
        },
        getFlight: async () => null,
      },
      { defaultCurrentDirectory: dir },
    );
    try {
      const waitRes = await client.callTool({
        name: "wait",
        arguments: { flightId: "flt-wait-mcp", timeoutSeconds: 5 },
      });
      expect(waitRes.isError).toBeFalsy();
      expect(observedReturnOnWaiting).toBe(true);
      const sc = waitRes.structuredContent as Record<string, unknown>;
      expect(sc.waitStatus).toBe("pending");
      expect(sc.terminal).toBe(false);
      expect((sc.flight as Record<string, unknown>).waitingOn).toEqual(waitingOn);
      expect(sc.pendingPermission).toEqual({ requestId: "permission-auth-9", version: "v-3", summary: "Bash: gh auth login",
        decisions: ["once", "deny"], auth: true, actionUrl: "https://github.com/login/device" });
      const text = (waitRes.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(text).toContain("is waiting on auth. Sign-in needed.");
      expect(text).toContain("scout permissions decide permission-auth-9 --version v-3 --decision <once|deny>");
      expect(text).toContain("`decision_read` with id permission-auth-9");
      const links = sc.links as Record<string, string>;
      expect(links.approval).toBe(new URL("/inbox?request=permission%3Apermission-auth-9", links.follow).href);
      expect(text).toContain(links.approval);
      expect(text).toContain("https://github.com/login/device");
    } finally {
      await close();
    }
  });
});
