import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEndpoint, InvocationRequest } from "@openscout/protocol";
import { promoteLocalEndpointProviderSession } from "./broker-local-endpoint-resolver.js";

import {
  tmuxReplyExitError,
  DEFAULT_CLAUDE_SCOUT_ALLOWED_TOOLS,
  claudeInstanceScoutMcpArgs,
  SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY,
  buildInvocationAttachmentsPrompt,
  resolveLocalAttachmentPath,
  SUPPORTED_LOCAL_AGENT_HARNESSES,
  SUPPORTED_SCOUT_HARNESSES,
  buildAttachedSessionInvocationPrompt,
  buildClaudeEndpointSessionOptions,
  buildCodexEndpointSessionOptions,
  codexHomeForEndpoint,
  buildLocalAgentDirectInvocationPrompt,
  buildLocalAgentNudge,
  buildPlainAcpInvocationPrompt,
  endpointInvocationPrompt,
  buildLocalAgentSystemPrompt,
  buildLocalAgentSystemPromptTemplate,
  clearEndpointFailureMetadata,
  endpointStateAfterSuccessfulSessionWarmup,
  areHarnessBinariesAvailable,
  brokerSnapshotMessages,
  localAgentReplyFromSnapshot,
  readBrokerReplySnapshot,
  getLocalAgentConfig,
  invokeLocalAgentEndpoint,
  ensureLocalSessionEndpointOnline,
  isLocalAgentEndpointAlive,
  listArchivedLocalAgentIds,
  loadRegisteredLocalAgentBindings,
  normalizeClaudeRuntimeLaunchArgs,
  normalizeGrokRuntimeLaunchArgs,
  normalizeLocalAgentSystemPrompt,
  renderLocalAgentSystemPromptTemplate,
  resolveLocalAgentContextWindowUsage,
  resolveLocalAgentBunScoutEntry,
  resolveLocalAgentScoutCliPath,
  startLocalAgent,
  stopLocalAgent,
  updateLocalAgentConfig,
  stripLocalAgentReplyMetadata,
  waitForLocalAgentReply,
  continuedSessionReplyWaitSeconds,
  flatSessionWasTypedInPlace,
  waitForReadyComposer,
} from "./local-agents";
import { buildCardlessSessionEndpoint } from "./broker-cardless-session";
import { DEFAULT_BROKER_URL } from "./broker-process-manager";
import { shutdownCodexAppServerAgent } from "./codex-app-server";
import { DeliveryBlockedError } from "./delivery-blocked";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
// The Bun entry depends on whether this checkout has a built CLI; its own tests are in "local agent Bun Scout entry".
const scoutCli = `bun ${JSON.stringify(resolveLocalAgentBunScoutEntry())}`;
const scoutSkillPath = join(repoRoot, ".agents", "skills", "scout", "SKILL.md");
const originalCodexBin = process.env.OPENSCOUT_CODEX_BIN;
const originalCodeXBin = process.env.CODEX_BIN;
const originalPath = process.env.PATH;
const originalNodeQualifier = process.env.OPENSCOUT_NODE_QUALIFIER;
const originalSupportDirectory = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
const originalOpenScoutHome = process.env.OPENSCOUT_HOME;
const originalOperatorName = process.env.OPENSCOUT_OPERATOR_NAME;
const originalOperatorHandle = process.env.OPENSCOUT_OPERATOR_HANDLE;
const originalCodexHomeSource = process.env.OPENSCOUT_CODEX_HOME_SOURCE;
const tempPaths = new Set<string>();

describe("local agent Scout CLI path", () => {
  test("published bundle uses its installed CLI even when a workspace entry also exists", () => {
    const root = mkdtempSync(join(tmpdir(), "scout-packaged-cli-"));
    tempPaths.add(root);
    const packageRoot = join(root, "node_modules", "@openscout", "scout");
    const cli = join(packageRoot, "bin", "scout.mjs");
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, "// installed CLI\n");
    const incorrectWorkspaceCli = join(root, "node_modules", "@openscout", "packages", "cli", "bin", "scout.mjs");
    mkdirSync(dirname(incorrectWorkspaceCli), { recursive: true });
    writeFileSync(incorrectWorkspaceCli, "// unrelated checkout\n");
    expect(resolveLocalAgentScoutCliPath(join(packageRoot, "dist", "runtime"))).toBe(cli);
  });

  test.each(["src", "dist"])("workspace %s runtime retains the monorepo CLI", (directory) => {
    const root = mkdtempSync(join(tmpdir(), "scout-workspace-cli-"));
    tempPaths.add(root);
    const cli = join(root, "packages", "cli", "bin", "scout.mjs");
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, "// workspace CLI\n");
    expect(resolveLocalAgentScoutCliPath(join(root, "packages", "runtime", directory))).toBe(cli);
  });
});

describe("local agent Bun Scout entry", () => {
  function workspace(files: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "scout-bun-entry-"));
    tempPaths.add(root);
    for (const file of ["packages/cli/bin/scout.mjs", ...files]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "// cli\n");
    }
    return root;
  }

  test("an unbuilt checkout runs the CLI source, since bin/scout.mjs needs dist/main.mjs", () => {
    const root = workspace(["packages/cli/src/main.ts"]);
    expect(resolveLocalAgentBunScoutEntry(join(root, "packages", "runtime", "src"))).toBe(join(root, "packages", "cli", "src", "main.ts"));
  });

  test("a built checkout keeps bin/scout.mjs", () => {
    const root = workspace(["packages/cli/src/main.ts", "packages/cli/dist/main.mjs"]);
    expect(resolveLocalAgentBunScoutEntry(join(root, "packages", "runtime", "src"))).toBe(join(root, "packages", "cli", "bin", "scout.mjs"));
  });

  test("a published bundle keeps its installed bin/scout.mjs", () => {
    const root = mkdtempSync(join(tmpdir(), "scout-bun-entry-packaged-"));
    tempPaths.add(root);
    const cli = join(root, "bin", "scout.mjs");
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, "// installed CLI\n");
    expect(resolveLocalAgentBunScoutEntry(join(root, "dist", "runtime"))).toBe(cli);
  });
});

function useTestOperatorIdentity(name = "operator", handle = "operator"): void {
  const home = mkdtempSync(join(tmpdir(), "openscout-user-config-"));
  tempPaths.add(home);
  process.env.OPENSCOUT_HOME = home;
  process.env.OPENSCOUT_OPERATOR_NAME = name;
  process.env.OPENSCOUT_OPERATOR_HANDLE = handle;
}

beforeEach(() => {
  useTestOperatorIdentity();
});

afterEach(() => {
  if (originalCodexBin === undefined) {
    delete process.env.OPENSCOUT_CODEX_BIN;
  } else {
    process.env.OPENSCOUT_CODEX_BIN = originalCodexBin;
  }
  if (originalCodeXBin === undefined) {
    delete process.env.CODEX_BIN;
  } else {
    process.env.CODEX_BIN = originalCodeXBin;
  }
  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
  if (originalNodeQualifier === undefined) {
    delete process.env.OPENSCOUT_NODE_QUALIFIER;
  } else {
    process.env.OPENSCOUT_NODE_QUALIFIER = originalNodeQualifier;
  }
  if (originalSupportDirectory === undefined) {
    delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  } else {
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = originalSupportDirectory;
  }
  if (originalOpenScoutHome === undefined) {
    delete process.env.OPENSCOUT_HOME;
  } else {
    process.env.OPENSCOUT_HOME = originalOpenScoutHome;
  }
  if (originalCodexHomeSource === undefined) {
    delete process.env.OPENSCOUT_CODEX_HOME_SOURCE;
  } else {
    process.env.OPENSCOUT_CODEX_HOME_SOURCE = originalCodexHomeSource;
  }
  if (originalOperatorName === undefined) {
    delete process.env.OPENSCOUT_OPERATOR_NAME;
  } else {
    process.env.OPENSCOUT_OPERATOR_NAME = originalOperatorName;
  }
  if (originalOperatorHandle === undefined) {
    delete process.env.OPENSCOUT_OPERATOR_HANDLE;
  } else {
    process.env.OPENSCOUT_OPERATOR_HANDLE = originalOperatorHandle;
  }

  for (const tempPath of tempPaths) {
    rmSync(tempPath, { recursive: true, force: true });
  }
  tempPaths.clear();
});

function writeReplyContextAwareCodexExecutable(directory: string): {
  executablePath: string;
  observedContextPath: string;
} {
  const executablePath = join(directory, "codex-app-server");
  const observedContextPath = join(directory, "observed-reply-context.json");
  writeFileSync(executablePath, `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let activeThreadId = "thread-unknown";
let resumedSandbox, resumedInstructions;

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const message = JSON.parse(trimmed);
  const id = message.id;
  const method = message.method;
  const params = message.params ?? {};

  if (method === "initialize") {
    console.log(JSON.stringify({ id, result: {} }));
    continue;
  }

  if (method === "thread/resume") {
    resumedSandbox = params.sandbox;
    resumedInstructions = params.baseInstructions;
    activeThreadId = String(params.threadId ?? "thread-unknown");
    const thread = { id: activeThreadId, path: \`/tmp/\${activeThreadId}.jsonl\` };
    console.log(JSON.stringify({ id, result: { thread } }));
    console.log(JSON.stringify({ method: "thread/started", params: { thread } }));
    continue;
  }

  if (method === "turn/start") {
    const contextPath = process.env.OPENSCOUT_REPLY_CONTEXT_FILE ?? "";
    const observed = {
      resumedSandbox, resumedInstructions, pid: process.pid, input: params.input,
      contextPath,
      exists: contextPath ? existsSync(contextPath) : false,
      context: contextPath && existsSync(contextPath) ? JSON.parse(readFileSync(contextPath, "utf8")) : null,
    };
    writeFileSync(${JSON.stringify(observedContextPath)}, JSON.stringify(observed, null, 2));
    activeThreadId = String(params.threadId ?? activeThreadId);
    console.log(JSON.stringify({ id, result: { turn: { id: "turn-1" } } }));
    console.log(JSON.stringify({ method: "turn/started", params: { threadId: activeThreadId, turn: { id: "turn-1", status: "inProgress", items: [] } } }));
    console.log(JSON.stringify({ method: "item/started", params: { threadId: activeThreadId, turnId: "turn-1", item: { type: "agentMessage", id: "msg-1", text: "" } } }));
    console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: activeThreadId, turnId: "turn-1", itemId: "msg-1", delta: "Reply context observed" } }));
    console.log(JSON.stringify({ method: "item/completed", params: { threadId: activeThreadId, turnId: "turn-1", item: { type: "agentMessage", id: "msg-1", text: "Reply context observed" } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: { threadId: activeThreadId, turn: { id: "turn-1", status: "completed", error: null } } }));
    continue;
  }

  console.log(JSON.stringify({ id, result: {} }));
}
`, "utf8");
  chmodSync(executablePath, 0o755);
  return { executablePath, observedContextPath };
}

describe("local agent prompts", () => {
  test("only attached placement routes Codex to the running app-server socket", () => {
    const baseEndpoint = {
      id: "endpoint.codex-attach",
      agentId: "session-codex-attach",
      nodeId: "node-1",
      harness: "codex" as const,
      transport: "codex_app_server" as const,
      state: "idle" as const,
      cwd: "/tmp/openscout",
    };
    for (const placement of [undefined, "background", "foreground"]) {
      expect(buildCodexEndpointSessionOptions({
        ...baseEndpoint,
        metadata: placement ? { placement } : {},
      }).connection).toBeUndefined();
    }
    expect(buildCodexEndpointSessionOptions({
      ...baseEndpoint,
      metadata: { placement: "attached", codexConnection: "attach" },
    }).connection).toEqual({ mode: "attach" });
    expect(buildCodexEndpointSessionOptions({
      ...baseEndpoint,
      metadata: { placement: "attached", codexSocketPath: "/tmp/x/control.sock" },
    }).connection).toEqual({ mode: "attach", socketPath: "/tmp/x/control.sock" });
  });

  test("separates managed background Codex state from the operator foreground store", () => {
    const supportDirectory = mkdtempSync(join(tmpdir(), "openscout-placement-"));
    const operatorCodexHome = join(supportDirectory, "operator-codex");
    tempPaths.add(supportDirectory);
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;
    process.env.OPENSCOUT_CODEX_HOME_SOURCE = operatorCodexHome;

    const baseEndpoint = {
      id: "endpoint.codex-placement",
      agentId: "session-codex-placement",
      nodeId: "node-1",
      harness: "codex" as const,
      transport: "codex_app_server" as const,
      state: "idle" as const,
      cwd: "/tmp/openscout",
    };
    const backgroundHome = codexHomeForEndpoint({
      ...baseEndpoint,
      metadata: { placement: "background" },
    });
    const foregroundHome = codexHomeForEndpoint({
      ...baseEndpoint,
      metadata: { placement: "foreground" },
    });

    expect(backgroundHome).toBe(join(supportDirectory, "runtime", "codex-background-home"));
    expect(foregroundHome).toBe(operatorCodexHome);
    expect(buildCodexEndpointSessionOptions({
      ...baseEndpoint,
      metadata: { placement: "background" },
    }).env?.CODEX_HOME).toBe(backgroundHome);

    // SCO-098: a thread Scout did not create lives in the operator store, so
    // an external-thread resume overrides background placement — the rollout
    // is not in the background home ("no rollout found" otherwise).
    const externalThreadOptions = buildCodexEndpointSessionOptions({
      ...baseEndpoint,
      metadata: { placement: "background", threadId: "external-thread-1" },
    });
    expect(externalThreadOptions.env?.CODEX_HOME).toBe(operatorCodexHome);
    expect(externalThreadOptions.env?.OPENSCOUT_CODEX_AUTH_SOURCE).toBeUndefined();

    for (const source of [
      "scout-cardless-session",
      "scout-isolated-agent-session",
      "scout-cli",
    ]) {
      const scoutBackgroundOptions = buildCodexEndpointSessionOptions({
        ...baseEndpoint,
        metadata: {
          placement: "background",
          source,
          threadId: `scout-thread-${source}`,
        },
      });
      expect(scoutBackgroundOptions.env?.CODEX_HOME).toBe(backgroundHome);
      expect(scoutBackgroundOptions.env?.OPENSCOUT_CODEX_AUTH_SOURCE)
        .toBe(join(operatorCodexHome, "auth.json"));
    }
  });

  test("resumes flat-dispatched Codex threads in the operator home while retaining managed background ownership", () => {
    const supportDirectory = mkdtempSync(join(tmpdir(), "openscout-flat-codex-home-"));
    const operatorCodexHome = join(supportDirectory, "operator-codex");
    tempPaths.add(supportDirectory);
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;
    process.env.OPENSCOUT_CODEX_HOME_SOURCE = operatorCodexHome;

    // Exercise the real endpoint builder: both paths carry the same Scout
    // source marker and acquire provider IDs, but only flat dispatch resumes
    // a thread that already belonged to the operator's harness.
    for (const flatDispatch of [true, false]) {
      const threadId = flatDispatch ? "desktop-existing-thread" : "scout-created-thread";
      const endpoint = buildCardlessSessionEndpoint({
        sessionId: `session-${threadId}`,
        transport: "codex_app_server",
        harness: "codex",
        cwd: supportDirectory,
        nodeId: "node-1",
        externalSessionId: threadId,
        nativeSessionId: threadId,
        flatDispatch,
      });
      expect(endpoint.metadata?.source).toBe("scout-cardless-session");
      expect(endpoint.metadata?.placement).toBe("background");
      const options = buildCodexEndpointSessionOptions(endpoint);
      expect(options.threadId).toBe(threadId);
      expect(options.requireExistingThread).toBe(true);
      expect(options.env?.CODEX_HOME).toBe(flatDispatch
        ? operatorCodexHome
        : join(supportDirectory, "runtime", "codex-background-home"));
      expect(options.env?.OPENSCOUT_CODEX_AUTH_SOURCE).toBe(flatDispatch
        ? undefined
        : join(operatorCodexHome, "auth.json"));
    }
  });

  test("applies an attached endpoint's explicit Codex permission boundary", () => {
    const options = buildCodexEndpointSessionOptions({
      id: "endpoint.scoutbot",
      agentId: "scoutbot",
      nodeId: "node-1",
      harness: "codex",
      transport: "codex_app_server",
      state: "waiting",
      cwd: "/tmp/openscout",
      metadata: {
        source: "scoutbot",
        approvalPolicy: "never",
        sandbox: "read-only",
        launchArgs: ["-c", "features.shell_tool=false"],
      },
    });

    expect(options.approvalPolicy).toBe("never");
    expect(options.sandbox).toBe("read-only");
    expect(options.launchArgs).toContain("features.shell_tool=false");
  });

  test("applies an attached Claude endpoint's model and effort metadata to launch args", () => {
    const options = buildClaudeEndpointSessionOptions({
      id: "endpoint.cardless-claude",
      agentId: "session-cardless-claude",
      nodeId: "node-1",
      harness: "claude",
      transport: "claude_stream_json",
      state: "idle",
      cwd: "/tmp/openscout",
      metadata: {
        cardless: true,
        launchArgs: [
          "--model", "stale-model",
          "--reasoning-effort", "low",
          "--allowedTools", "Read,Grep",
        ],
        model: "claude-opus-4-8",
        reasoningEffort: "high",
      },
    });

    expect(options.launchArgs).toEqual([
      "--allowedTools", "Read,Grep",
      "--model", "claude-opus-4-8",
      "--effort", "high",
    ]);
  });

  test("derives context-window usage from observed token metadata", () => {
    expect(resolveLocalAgentContextWindowUsage({
      session: {
        id: "session-1",
        name: "Codex",
        adapterType: "codex",
        status: "active",
        providerMeta: {
          observeUsage: {
            contextInputTokens: 1080,
            totalTokens: 1080,
            contextWindowTokens: 200_000,
          },
        },
      },
      turns: [],
    })).toEqual({
      contextInputTokens: 1080,
      totalTokens: 1080,
      contextWindowTokens: 200_000,
      usedPercent: 1,
    });

    expect(resolveLocalAgentContextWindowUsage({
      session: {
        id: "session-2",
        name: "Codex",
        adapterType: "codex",
        status: "active",
        providerMeta: {
          observeUsage: {
            totalTokens: 42,
          },
        },
      },
      turns: [],
    })).toEqual({
      contextInputTokens: null,
      totalTokens: 42,
      contextWindowTokens: null,
      usedPercent: null,
    });

    expect(resolveLocalAgentContextWindowUsage({
      session: {
        id: "session-3",
        name: "Codex",
        adapterType: "codex",
        status: "active",
        providerMeta: {
          observeUsage: {
            contextInputTokens: 129_200,
            totalTokens: 4_604_127,
            contextWindowTokens: 258_400,
          },
        },
      },
      turns: [],
    })).toEqual({
      contextInputTokens: 129_200,
      totalTokens: 4_604_127,
      contextWindowTokens: 258_400,
      usedPercent: 50,
    });
  });

  test("accepts an explicit Codex executable for app-server warmup without starting it, even when PATH is empty", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-codex-warmup-"));
    tempPaths.add(tempRoot);
    // The runtime asks this on timers and requests: running Codex here would
    // hold its main thread for every candidate.
    const started = join(tempRoot, "started");
    const executable = join(tempRoot, "codex");
    writeFileSync(executable, `#!/bin/sh\n: > '${started}'\necho codex-cli 0.999.0\n`, "utf8");
    chmodSync(executable, 0o755);
    process.env.OPENSCOUT_CODEX_BIN = executable;
    delete process.env.CODEX_BIN;
    process.env.PATH = "";

    expect(areHarnessBinariesAvailable({
      harness: "codex",
      transport: "codex_app_server",
    })).toBe(true);
    expect(existsSync(started)).toBe(false);
  });

  test("clears stale endpoint failure metadata after successful session warmup", () => {
    expect(clearEndpointFailureMetadata({
      source: "scoutbot",
      lastError: "codex_app_server session unavailable: old-thread",
      lastFailedAt: 123,
      threadId: "new-thread",
    })).toEqual({
      source: "scoutbot",
      threadId: "new-thread",
    });
  });

  test("marks warmed local session endpoints idle unless they are active", () => {
    expect(endpointStateAfterSuccessfulSessionWarmup("offline")).toBe("idle");
    expect(endpointStateAfterSuccessfulSessionWarmup("waiting")).toBe("idle");
    expect(endpointStateAfterSuccessfulSessionWarmup("idle")).toBe("idle");
    expect(endpointStateAfterSuccessfulSessionWarmup("active")).toBe("active");
  });

  test("Scout harness attribution accepts Flue without making it a managed local launcher", () => {
    expect(SUPPORTED_SCOUT_HARNESSES).toContain("flue");
    expect(SUPPORTED_LOCAL_AGENT_HARNESSES).not.toContain("flue");
    expect(SUPPORTED_LOCAL_AGENT_HARNESSES).toContain("pi");
    expect(SUPPORTED_LOCAL_AGENT_HARNESSES).toContain("grok");
    expect(SUPPORTED_LOCAL_AGENT_HARNESSES).toContain("grok-acp");
    expect(SUPPORTED_LOCAL_AGENT_HARNESSES).toContain("kimi");
    expect(SUPPORTED_SCOUT_HARNESSES).toContain("kimi");
  });

  test("binds an OpenCode card to the opencode_acp transport instead of falling back to claude", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-opencode-card-"));
    tempPaths.add(tempRoot);
    const supportDirectory = join(tempRoot, "support");
    const projectRoot = join(tempRoot, "projects", "openscout");
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(supportDirectory, { recursive: true });

    const status = await startLocalAgent({
      projectPath: projectRoot,
      agentName: "opencode-scout",
      displayName: "Opencode Scout",
      harness: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      ensureOnline: false,
    });

    expect(status.harness).toBe("opencode");
    expect(status.transport).toBe("opencode_acp");

    const config = await getLocalAgentConfig(status.agentId);
    expect(config?.runtime.harness).toBe("opencode");
    expect(config?.runtime.transport).toBe("opencode_acp");
    expect(config?.model).toBe("opencode-go/deepseek-v4.1-flash");
  });

  test("fails closed on an explicit unknown harness instead of defaulting to claude", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-unknown-harness-"));
    tempPaths.add(tempRoot);
    const supportDirectory = join(tempRoot, "support");
    const projectRoot = join(tempRoot, "projects", "openscout");
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(supportDirectory, { recursive: true });

    // `opencode2` is the product-V2 integration, not a routable harness. An
    // explicit request must error rather than silently produce a claude agent.
    await expect(startLocalAgent({
      projectPath: projectRoot,
      agentName: "unknown-harness-scout",
      harness: "opencode2" as never,
      ensureOnline: false,
    })).rejects.toThrow('Unsupported local agent harness "opencode2"');
  });

  test("hydrates persisted Codex thread ids onto local endpoint metadata", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-local-agent-binding-"));
    tempPaths.add(tempRoot);
    const supportDirectory = join(tempRoot, "support");
    const projectRoot = join(tempRoot, "projects", "talkie");
    const actorId = "talkie.test-node";
    const runtimeDirectory = join(supportDirectory, "runtime", "agents", actorId);
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;
    process.env.OPENSCOUT_NODE_QUALIFIER = "test-node";
    mkdirSync(runtimeDirectory, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    writeFileSync(join(runtimeDirectory, "session-catalog.json"), JSON.stringify({
      activeSessionId: "codex-thread-talkie",
      sessions: [{
        id: "codex-thread-talkie",
        startedAt: Date.now(),
        cwd: projectRoot,
        harness: "codex",
        transport: "codex_app_server",
      }],
    }), "utf8");
    mkdirSync(supportDirectory, { recursive: true });
    writeFileSync(join(supportDirectory, "relay-agents.json"), JSON.stringify({
      version: 1,
      agents: {
        talkie: {
          agentId: "talkie",
          definitionId: "talkie",
          projectName: "talkie",
          projectRoot,
          defaultHarness: "codex",
          runtime: {
            cwd: projectRoot,
            harness: "codex",
            transport: "codex_app_server",
            sessionId: "relay-talkie-codex",
            wakePolicy: "on_demand",
          },
        },
      },
    }), "utf8");

    const [binding] = await loadRegisteredLocalAgentBindings("node.local");

    expect(binding?.agent.id).toBe(actorId);
    expect(binding?.agent.metadata?.brokerRegistered).toBe(true);
    expect(binding?.endpoint.sessionId).toBe("relay-talkie-codex");
    expect(binding?.endpoint.metadata?.externalSessionId).toBe("codex-thread-talkie");
    expect(binding?.endpoint.metadata?.threadId).toBe("codex-thread-talkie");
  });

  test("registered agents get a local reference and only their transport's reply rule", () => {
    for (const transport of ["tmux", "codex_app_server", "claude_stream_json", "pi_rpc"] as const) {
      const prompt = buildLocalAgentSystemPrompt("shaper", "shaper", "/project/shaper", { transport });
      expect(prompt).toContain('"shaper"');
      expect(prompt).toContain("/project/shaper");
      expect(prompt).toContain(scoutSkillPath);
      expect(prompt).toContain("scout ask --operator");
      expect(prompt).not.toMatch(/search index|inbox --as|channel <name>|Collaboration contract/);
      if (transport === "tmux") {
        expect(prompt).toContain(`${scoutCli} reply --as shaper --ref`);
        expect(prompt).not.toContain("automatically");
      } else {
        expect(prompt).toContain("final answer automatically unless");
        expect(prompt).not.toContain("reply --as");
      }
    }
  });

  test("legacy generated node-based prompts normalize away so bun defaults can replace them", () => {
    const legacyPrompt = renderLocalAgentSystemPromptTemplate(
      buildLocalAgentSystemPromptTemplate(),
      {
        agentId: "shaper",
        displayName: "Shaper",
        projectName: "shaper",
        projectPath: "/Users/guest/dev/shaper",
        brokerUrl: DEFAULT_BROKER_URL,
        relayCommand: `node ${JSON.stringify(join(repoRoot, "packages", "cli", "bin", "scout.mjs"))}`,
        projectsRoot: "/Users/guest/dev",
        relayHub: "/Users/guest/.openscout/relay",
        openscoutRoot: repoRoot,
        scoutSkill: scoutSkillPath,
      },
    );

    expect(
      normalizeLocalAgentSystemPrompt("shaper", "shaper", "/Users/guest/dev/shaper", legacyPrompt),
    ).toBeUndefined();
  });

  test("explicit tmux generated prompts normalize away as current defaults", () => {
    process.env.OPENSCOUT_PROJECTS_ROOT = "/Users/guest/dev";
    process.env.OPENSCOUT_RELAY_HUB = "/Users/guest/.openscout/relay";

    const prompt = buildLocalAgentSystemPrompt(
      "shaper",
      "shaper",
      "/Users/guest/dev/shaper",
      { transport: "tmux" },
    );

    expect(
      normalizeLocalAgentSystemPrompt("shaper", "shaper", "/Users/guest/dev/shaper", prompt),
    ).toBeUndefined();
  });

  test("system prompt template renders shared fragments, path aliases, and env variables at wake time", () => {
    process.env.OPENSCOUT_TEST_PROMPT_VAR = "broker-ready";
    process.env.OPENSCOUT_PROJECTS_ROOT = "/Users/guest/dev";
    process.env.OPENSCOUT_RELAY_HUB = "/Users/guest/.openscout/relay";

    const prompt = renderLocalAgentSystemPromptTemplate(
      [
        buildLocalAgentSystemPromptTemplate(),
        "",
        "Base path: {{base_path}}",
        "Workspace root: {{workspace_root}}",
        "Protocol alias:",
        "{{protocol}}",
        "Flag: {{env.OPENSCOUT_TEST_PROMPT_VAR}}",
      ].join("\n"),
      {
        agentId: "shaper",
        displayName: "Shaper",
        projectName: "shaper",
        projectPath: "/Users/guest/dev/shaper",
        brokerUrl: DEFAULT_BROKER_URL,
        relayCommand: "bun relay",
        projectsRoot: "/Users/guest/dev",
        relayHub: "/Users/guest/.openscout/relay",
        openscoutRoot: repoRoot,
        scoutSkill: scoutSkillPath,
      },
    );

    expect(prompt).toContain("Base path: /Users/guest/dev");
    expect(prompt).toContain("Workspace root: /Users/guest/dev/shaper");
    expect(prompt).not.toContain(`Broker URL: ${DEFAULT_BROKER_URL}`);
    expect(prompt).toContain("bun relay reply --as shaper --ref");
    expect(prompt).toContain(scoutSkillPath);
    expect(prompt).toContain("Flag: broker-ready");
  });

  test("nudge includes task, context, and relay reply instructions", () => {
    const prompt = buildLocalAgentNudge(
      "shaper",
      {
        id: "inv-1",
        requesterId: "hudson",
        requesterNodeId: "node-1",
        targetAgentId: "shaper",
        action: "consult",
        task: "Find the session restore race.",
        context: {
          file: "ShaperProvider.tsx",
        },
        conversationId: "dm.operator.shaper",
        messageId: "msg-request-1",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
      },
      "flt-1",
    );

    // The task comes first, as written; no header in front of it.
    expect(prompt.startsWith("Find the session restore race.")).toBe(true);
    expect(prompt).toContain('Context: {"file":"ShaperProvider.tsx"}');
    expect(prompt).toContain(`${scoutCli} reply --as shaper --ref msg-request-1 "<answer>"`);
    expect(prompt).toContain("Text in this terminal stays here");
    expect(prompt).not.toContain("collaboration contract");
    expect(prompt).not.toContain("[ask:flt-1]");
    expect(prompt).not.toContain("@hudson <your response>");
  });

  test("agy over ACP gets the task, sender and reply hint", () => {
    const base = {
      id: "inv-1",
      requesterId: "hudson",
      requesterNodeId: "node-1",
      targetAgentId: "shaper",
      task: "Find the session restore race.",
      conversationId: "dm.operator.shaper",
      messageId: "msg-request-1",
      ensureAwake: true,
      stream: false,
      createdAt: 1,
    } as const;
    expect(buildPlainAcpInvocationPrompt({ ...base, action: "consult" }))
      .toBe("Find the session restore race. (From hudson through Scout. Your final answer is the reply.)");
    expect(buildPlainAcpInvocationPrompt({ ...base, action: "wake" }))
      .toBe("Find the session restore race. (For your information, from hudson through Scout. No reply needed.)");
    const execute = buildPlainAcpInvocationPrompt({ ...base, action: "execute" });
    expect(execute).not.toContain("broker-visible");
    expect(execute).not.toContain("Task:");
  });

  const operatorTurn = {
    id: "inv-1",
    origin: { source: "unknown" },
    requesterId: "operator",
    requesterNodeId: "node-1",
    targetAgentId: "codex",
    action: "consult",
    task: "What changed in the router?\n  Keep it short.",
    conversationId: "dm.operator.codex",
    messageId: "msg-request-1",
    ensureAwake: true,
    stream: false,
    createdAt: 1,
  } as const;

  function promptEndpoint(transport: AgentEndpoint["transport"], sessionBacked = true): AgentEndpoint {
    return {
      id: "endpoint-1",
      agentId: "codex",
      nodeId: "node-1",
      harness: "codex",
      transport,
      state: "idle",
      metadata: { sessionBacked },
    } as AgentEndpoint;
  }

  test("new and continued Scout messages keep the operator text and one reply hint", () => {
    for (const transport of [
      "codex_app_server", "claude_stream_json", "pi_rpc", "grok_acp", "kimi_acp",
      "cursor_acp", "opencode_acp", "devin_acp", "antigravity_acp",
    ] as const) {
      for (const session of ["new", "existing"] as const) {
        const endpoint = promptEndpoint(transport, session === "existing");
        expect(endpointInvocationPrompt(endpoint, "codex", {
          ...operatorTurn, execution: { session },
        })).toBe(operatorTurn.task + "\n\n(Via Scout. Your final answer is the reply.)");
        expect(endpointInvocationPrompt(endpoint, "codex", { ...operatorTurn, task: "/compact" })).toBe("/compact");
      }
    }
  });

  test("peer slash commands stay messages in Claude, Pi and pairing while operator commands stay native", () => {
    for (const transport of ["claude_stream_json", "pi_rpc", "pairing_bridge"] as const) {
      for (const attached of [false, true]) {
        const endpoint = promptEndpoint(transport, attached);
        const command = { ...operatorTurn, task: "/compact keep the plan" };
        for (const action of ["consult", "wake"] as const) {
          const peer = endpointInvocationPrompt(endpoint, "agent", { ...command, requesterId: "lead", action });
          expect(peer).toStartWith("Scout message\n\n" + command.task + "\n\n");
          expect(peer).toContain("From @lead through Scout.");
        }
        expect(endpointInvocationPrompt(endpoint, "agent", command)).toBe(command.task);
      }
    }
  });

  test("an unverified remote operator keeps Scout provenance unlike the local operator", () => {
    const endpoint = promptEndpoint("codex_app_server");
    const actor = { actorId: "operator", rootActorId: "operator" };
    expect(endpointInvocationPrompt(endpoint, "codex", {
      ...operatorTurn,
      metadata: { attribution: { ...actor, source: "local-admin" } },
    })).toBe(operatorTurn.task + "\n\n(Via Scout. Your final answer is the reply.)");

    const remote = endpointInvocationPrompt(endpoint, "codex", {
      ...operatorTurn,
      requesterNodeId: "node-2",
      metadata: { attribution: { ...actor, source: "unverified", peerKeyId: "operator" } },
    });
    expect(remote).toContain("unverified sender operator");
  });

  test("operator prompts keep attachments, user context and fork provenance", () => {
    const prompt = endpointInvocationPrompt(promptEndpoint("codex_app_server"), "codex", {
      ...operatorTurn,
      execution: { session: "fork", forkFromSessionId: "session-1" },
      context: {
        focus: "routing",
        [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
          { id: "att-1", mediaType: "image/png", fileName: "router.png", url: "https://example.org/router.png" },
        ],
      },
    });
    expect(prompt.startsWith(operatorTurn.task)).toBe(true);
    expect(prompt).toContain("Attachments:");
    expect(prompt).toContain("https://example.org/router.png");
    expect(prompt).toContain('Context: {"focus":"routing"}');
    expect(prompt).toContain("picks up from session-1");
    expect(prompt).not.toMatch(/<!-- SCOUT|ScoutReplyContext|<details>|Task:/);
  });

  test("peer asks keep their transport's reply contract even with a UI source", () => {
    const peer = { ...operatorTurn, requesterId: "reviewer", metadata: { source: "scout-web" } };
    for (const sessionBacked of [true, false]) {
      const prompt = endpointInvocationPrompt(promptEndpoint("codex_app_server", sessionBacked), "codex", peer);
      expect(prompt.startsWith(peer.task)).toBe(true);
      expect(prompt.split(peer.task)).toHaveLength(2);
      expect(prompt).toContain("From @reviewer through Scout");
      expect(prompt).toContain("final answer goes back automatically");
      expect(prompt).not.toMatch(/ScoutReplyContext|SCOUT BROKER|search index|delivery:|msg-request-1|dm.operator/);
    }
    expect(endpointInvocationPrompt(promptEndpoint("grok_acp"), "codex", peer))
      .toBe(buildPlainAcpInvocationPrompt(peer));
  });

  test("operator asks that need explicit completion keep the reply instructions", () => {
    for (const transport of ["codex_app_server", "grok_acp"] as const) {
      const prompt = endpointInvocationPrompt(promptEndpoint(transport), "codex", {
        ...operatorTurn,
        metadata: { completion: { mode: "explicit" }, completionFlightId: "flt-1" },
      });
      expect(prompt).toContain("Explicit completion");
      expect(prompt).toContain("current_reply_context");
      expect(prompt).toContain("ref inv-1");
      expect(prompt).toContain("stable requestId");
      expect(prompt).not.toContain("automatically");
    }
  });

  test("wake nudge delivers direct messages without reply marker instructions", () => {
    const prompt = buildLocalAgentNudge(
      "shaper",
      {
        id: "inv-1",
        requesterId: "hudson",
        requesterNodeId: "node-1",
        targetAgentId: "shaper",
        action: "wake",
        task: "The branch is ready for review.",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
      },
      "flt-1",
    );

    expect(prompt.startsWith("The branch is ready for review.")).toBe(true);
    expect(prompt).toContain("From @hudson through Scout. FYI. No reply needed.");
    expect(prompt).not.toContain("[ask:flt-1]");
    expect(prompt).not.toContain(`${scoutCli} send --as shaper`);
  });

  test("nudge and invocation prompts surface originating message attachments", () => {
    const invocation = {
      id: "inv-1",
      requesterId: "hudson",
      requesterNodeId: "node-1",
      targetAgentId: "shaper",
      action: "wake",
      task: "Can you look at the screenshot?",
      context: {
        [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
          {
            id: "att-1",
            mediaType: "image/png",
            fileName: "screenshot.png",
            url: "http://127.0.0.1:3200/api/blobs/blob-1",
          },
        ],
      },
      conversationId: "dm.operator.shaper",
      messageId: "msg-request-1",
      ensureAwake: true,
      stream: false,
      createdAt: 1,
    } as const;

    const nudge = buildLocalAgentNudge("shaper", invocation, "flt-1");
    const directPrompt = buildLocalAgentDirectInvocationPrompt("shaper", invocation);

    for (const prompt of [nudge, directPrompt]) {
      expect(prompt).toContain("Attachments:");
      expect(prompt).toContain("- screenshot.png (image/png): http://127.0.0.1:3200/api/blobs/blob-1");
      expect(prompt).toContain("Fetch/open the attachment URL");
      expect(prompt).not.toContain(SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY);
    }
  });

  test("Scoutbot attachment prompts expose stable IDs and its bounded text/code reader", () => {
    const invocation = {
      id: "inv-scoutbot-attachment", requesterId: "operator", requesterNodeId: "node-1",
      targetAgentId: "scoutbot", action: "consult", task: "Explain this code",
      context: { [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [{
        id: "att-source", mediaType: "text/plain", fileName: "example.ts",
        url: "http://127.0.0.1:3200/api/blobs/blob-source",
      }] },
      conversationId: "c.scoutbot", messageId: "msg-source", ensureAwake: true,
      stream: false, createdAt: 1,
    } as const;
    for (const prompt of [
      buildLocalAgentNudge("scoutbot", invocation, "flt-source"),
      buildLocalAgentDirectInvocationPrompt("scoutbot", invocation),
    ]) {
      expect(prompt).toContain("- example.ts (text/plain): http://127.0.0.1:3200/api/blobs/blob-source");
      expect(prompt).toContain("attachmentId=att-source");
      expect(prompt).toContain("Use attachment_read with attachmentId");
      expect(prompt).toContain("Binary/image inspection is unavailable");
      expect(prompt).not.toContain("Fetch/open the attachment URL");
    }
  });

  test("attachment prompts resolve blobKey via web origin and omit unfetchable locators", () => {
    const previous = process.env.OPENSCOUT_WEB_BUN_URL;
    process.env.OPENSCOUT_WEB_BUN_URL = "http://127.0.0.1:43200";
    try {
      const withBlobKey = {
        id: "inv-blob",
        requesterId: "hudson",
        requesterNodeId: "node-1",
        targetAgentId: "shaper",
        action: "wake" as const,
        task: "Inspect the image",
        context: {
          [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
            {
              id: "att-blob",
              mediaType: "image/png",
              fileName: "shot.png",
              blobKey: "blob-42",
            },
            {
              id: "att-relative",
              mediaType: "image/png",
              fileName: "relative.png",
              url: "/api/blobs/blob-rel",
            },
            {
              id: "att-other-path",
              mediaType: "text/plain",
              fileName: "notes.txt",
              url: "/api/other/notes.txt",
            },
          ],
        },
        conversationId: "dm.operator.shaper",
        messageId: "msg-1",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
      };
      const prompt = buildLocalAgentDirectInvocationPrompt("shaper", withBlobKey);
      expect(prompt).toContain("- shot.png (image/png): http://127.0.0.1:43200/api/blobs/blob-42");
      expect(prompt).toContain("- relative.png (image/png): http://127.0.0.1:43200/api/blobs/blob-rel");
      expect(prompt).not.toContain("notes.txt");
      expect(prompt).not.toContain("/api/other/notes.txt");
      expect(prompt).not.toContain("blob:blob-42");
    } finally {
      if (previous === undefined) {
        delete process.env.OPENSCOUT_WEB_BUN_URL;
      } else {
        process.env.OPENSCOUT_WEB_BUN_URL = previous;
      }
    }

    const previousMissing = process.env.OPENSCOUT_WEB_BUN_URL;
    const previousPublic = process.env.OPENSCOUT_WEB_PUBLIC_ORIGIN;
    const previousVite = process.env.OPENSCOUT_WEB_VITE_URL;
    delete process.env.OPENSCOUT_WEB_BUN_URL;
    delete process.env.OPENSCOUT_WEB_PUBLIC_ORIGIN;
    delete process.env.OPENSCOUT_WEB_VITE_URL;
    try {
      const blobOnly = {
        id: "inv-orphan",
        requesterId: "hudson",
        requesterNodeId: "node-1",
        targetAgentId: "shaper",
        action: "wake" as const,
        task: "Inspect the image",
        context: {
          [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
            {
              id: "att-orphan",
              mediaType: "image/png",
              blobKey: "blob-missing-origin",
            },
          ],
        },
        conversationId: "dm.operator.shaper",
        messageId: "msg-2",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
      };
      const prompt = buildLocalAgentDirectInvocationPrompt("shaper", blobOnly);
      expect(prompt).not.toContain("Attachments:");
      expect(prompt).not.toContain("blob:blob-missing-origin");
    } finally {
      if (previousMissing === undefined) {
        delete process.env.OPENSCOUT_WEB_BUN_URL;
      } else {
        process.env.OPENSCOUT_WEB_BUN_URL = previousMissing;
      }
      if (previousPublic === undefined) {
        delete process.env.OPENSCOUT_WEB_PUBLIC_ORIGIN;
      } else {
        process.env.OPENSCOUT_WEB_PUBLIC_ORIGIN = previousPublic;
      }
      if (previousVite === undefined) {
        delete process.env.OPENSCOUT_WEB_VITE_URL;
      } else {
        process.env.OPENSCOUT_WEB_VITE_URL = previousVite;
      }
    }
  });

  test("local agents get direct file paths for local chat-blobs, local: keys, and canonical sha256 blobs without web auth", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "scout-local-attachments-"));
    try {
      const chatBlobDir = join(stateDir, "chat-blobs");
      const namedId = "471b987c-adec-44f6-93e3-87f396f6e42c";
      const namedDir = join(chatBlobDir, "named", namedId);
      mkdirSync(namedDir, { recursive: true });
      const namedPng = join(namedDir, "1.png");
      writeFileSync(namedPng, "png-bytes");

      const rawId = "raw-blob-99";
      writeFileSync(join(chatBlobDir, rawId), "raw-png-bytes");

      const directFile = join(stateDir, "grab.png");
      writeFileSync(directFile, "direct-png-bytes");

      const sha256 = "a".repeat(64);
      const canonicalDir = join(stateDir, "blobs", "sha256");
      mkdirSync(canonicalDir, { recursive: true });
      writeFileSync(join(canonicalDir, sha256), "canonical-png-bytes");

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OPENSCOUT_STATE_DIR: stateDir,
        OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://scout.local",
      };

      const prompt = buildInvocationAttachmentsPrompt({
        id: "inv-local-files",
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "agy",
        action: "consult",
        task: "why are we getting this error?",
        conversationId: "dm.operator.agy",
        messageId: "msg-local-1",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
        context: {
          [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
            {
              id: namedId,
              mediaType: "image/png",
              fileName: "1.png",
              url: `http://scout.local/api/blobs/${namedId}`,
            },
            {
              id: rawId,
              mediaType: "image/png",
              fileName: "raw-shot.png",
              url: `/api/blobs/${rawId}`,
            },
            {
              id: "att-direct",
              mediaType: "image/png",
              fileName: "grab.png",
              blobKey: `local:${directFile}`,
              url: "/api/channels/c1/attachments/att-direct",
            },
            {
              id: "att-canonical",
              mediaType: "image/png",
              fileName: "canonical.png",
              blob: { sha256, mediaType: "image/png", byteSize: 19 },
              conversationId: "dm.operator.agy",
              messageId: "msg-local-1",
            },
          ],
        },
      }, env);

      expect(prompt).toBeDefined();
      expect(prompt).toContain(`- 1.png (image/png): ${namedPng}`);
      const materializedRaw = join(chatBlobDir, "named", rawId, "raw-shot.png");
      expect(existsSync(materializedRaw)).toBe(true);
      expect(readFileSync(materializedRaw, "utf8")).toBe("raw-png-bytes");
      expect(prompt).toContain(`- raw-shot.png (image/png): ${materializedRaw}`);
      expect(prompt).toContain(`- grab.png (image/png): ${directFile}`);
      const materializedCanonical = join(chatBlobDir, "named", `sha256-${sha256}`, "canonical.png");
      expect(existsSync(materializedCanonical)).toBe(true);
      expect(readFileSync(materializedCanonical, "utf8")).toBe("canonical-png-bytes");
      expect(prompt).toContain(`- canonical.png (image/png): ${materializedCanonical}`);
      expect(prompt).toContain("Read the local file path directly");
      expect(prompt).not.toContain("http://scout.local/api/blobs/");
      expect(prompt).not.toContain("Fetch/open the attachment URL");
      expect(prompt).not.toContain("attachment_read(");

      // Remote URLs stay URLs even when the path resembles /api/blobs/<id>.
      expect(resolveLocalAttachmentPath({
        id: namedId,
        mediaType: "image/png",
        fileName: "1.png",
        url: `https://example.org/api/blobs/${namedId}`,
      }, env)).toBeNull();

      // Missing local: pointers must never be promoted into broken /api/blobs/local:... URLs.
      const missingLocalPrompt = buildInvocationAttachmentsPrompt({
        id: "inv-missing-local",
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "agy",
        action: "consult",
        task: "Check missing file",
        conversationId: "dm.operator.agy",
        messageId: "msg-local-2",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
        context: {
          [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
            {
              id: "att-missing",
              mediaType: "image/png",
              fileName: "gone.png",
              blobKey: `local:${join(stateDir, "does-not-exist.png")}`,
            },
          ],
        },
      }, env);
      expect(missingLocalPrompt).toBeUndefined();

      // Mixed local + remote attachments include both paths and URLs with a combined instruction.
      const mixedPrompt = buildInvocationAttachmentsPrompt({
        id: "inv-mixed",
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "agy",
        action: "consult",
        task: "Compare these",
        conversationId: "dm.operator.agy",
        messageId: "msg-local-3",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
        context: {
          [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
            {
              id: namedId,
              mediaType: "image/png",
              fileName: "1.png",
              url: `http://scout.local/api/blobs/${namedId}`,
            },
            {
              id: "att-remote",
              mediaType: "image/png",
              fileName: "remote.png",
              url: "https://example.org/remote.png",
            },
          ],
        },
      }, env);
      expect(mixedPrompt).toContain(`- 1.png (image/png): ${namedPng}`);
      expect(mixedPrompt).toContain("- remote.png (image/png): https://example.org/remote.png [attachmentId=att-remote]");
      expect(mixedPrompt).toContain("Read local file paths directly or fetch/open attachment URLs");

      // Scoutbot keeps its bounded attachment_read contract rather than receiving host file paths.
      const scoutbotPrompt = buildInvocationAttachmentsPrompt({
        id: "inv-scoutbot-local",
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "scoutbot",
        action: "consult",
        task: "Look at this",
        conversationId: "c.scoutbot",
        messageId: "msg-local-4",
        ensureAwake: true,
        stream: false,
        createdAt: 1,
        context: {
          [SCOUT_MESSAGE_ATTACHMENTS_CONTEXT_KEY]: [
            {
              id: namedId,
              mediaType: "image/png",
              fileName: "1.png",
              url: `http://scout.local/api/blobs/${namedId}`,
            },
          ],
        },
      }, env);
      expect(scoutbotPrompt).toContain(`http://scout.local/api/blobs/${namedId}`);
      expect(scoutbotPrompt).not.toContain(namedPng);
      expect(scoutbotPrompt).toContain("Use attachment_read with attachmentId");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("borrowed sessions keep their own instructions unless explicitly configured", () => {
    for (const [endpoint, build] of [
      [promptEndpoint("codex_app_server"), buildCodexEndpointSessionOptions],
      [{ ...promptEndpoint("claude_stream_json"), harness: "claude" as const }, buildClaudeEndpointSessionOptions],
    ] as const) {
      expect(build(endpoint).systemPrompt).toBe("");
      expect(build({ ...endpoint, metadata: { ...endpoint.metadata, systemPrompt: "Project role" } }).systemPrompt).toBe("Project role");
    }
  });

  test("terminal messages keep command-like payloads behind plain text", () => {
    const request = { ...operatorTurn, requesterId: "peer", task: "/clear" };
    expect(buildLocalAgentNudge("worker", request, "flt")).toStartWith("Scout message\n\n/clear");
  });

  test("an introduction belongs to one native session and reply method, never a routing alias", () => {
    const peer = { ...operatorTurn, requesterId: "lead", execution: { session: "existing" as const } };
    for (const [harness, transport] of [["codex", "codex_app_server"], ["claude", "claude_stream_json"]] as const) {
      const intro = { sessionId: "native-1", harness, via: transport, version: 1 };
      const endpoint = { ...promptEndpoint(transport), harness, metadata: { sessionBacked: true,
        externalSessionId: "native-1", scoutIntroduction: intro } };
      const follow = endpointInvocationPrompt(endpoint, harness, peer);
      expect(follow).toBe(peer.task + "\n\n(From @lead through Scout. Your final answer is the reply.)");
      for (const changed of [{ sessionId: "native-2" }, { via: "tmux" }, { harness: "other" }, { version: 0 }]) {
        expect(endpointInvocationPrompt({ ...endpoint, metadata: {
          ...endpoint.metadata, scoutIntroduction: { ...intro, ...changed },
        } }, harness, peer)).toContain("Scout connects agents");
      }
      // A named ask defaults to "new" even when the resolver chose the running agent.
      expect(endpointInvocationPrompt(endpoint, harness, { ...peer, execution: { session: "new" } })).toBe(follow);
      expect(endpointInvocationPrompt(endpoint, harness, { ...peer, execution: { session: "fork" } })).toContain("Scout connects agents");
      expect(endpointInvocationPrompt({ ...endpoint, metadata: { ...endpoint.metadata, pendingExternalSession: true } },
        harness, peer)).toContain("Scout connects agents");
      expect(endpointInvocationPrompt(endpoint, harness, { ...peer, action: "wake" })).toContain("No reply needed");
      expect(endpointInvocationPrompt(endpoint, harness, { ...peer, metadata: { completion: { mode: "explicit" } } }))
        .toContain("ref inv-1");
    }
  });

  test("registered Codex replies resume and reuse the qualified worker even when its display alias differs", async () => {
    const root = mkdtempSync(join(tmpdir(), "registered-codex-reply-"));
    process.env.OPENSCOUT_NODE_QUALIFIER = "test-node";
    tempPaths.add(root);
    const support = join(root, "support");
    mkdirSync(support);
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = support;
    const fixture = writeReplyContextAwareCodexExecutable(root);
    process.env.OPENSCOUT_CODEX_BIN = fixture.executablePath;
    const agentId = "writer.test-node", sessionId = "relay-writer-test-node-codex", threadId = "thread-reply-context-1";
    const runtime = { cwd: root, harness: "codex", transport: "codex_app_server", sessionId,
      permissionProfile: "workspace_write", wakePolicy: "on_demand" };
    writeFileSync(join(support, "relay-agents.json"), JSON.stringify({ version: 1, agents: {
      [agentId]: { agentId, definitionId: "writer", projectName: "example", projectRoot: root,
        defaultHarness: "codex", runtime, harnessProfiles: { codex: runtime } },
    } }));
    const endpoint: AgentEndpoint = {
      id: "endpoint.writer", nodeId: "test-node", agentId, sessionId, state: "idle", harness: "codex",
      transport: "codex_app_server", cwd: root, projectRoot: root,
      metadata: { source: "relay-agent-registry", agentName: "writer", runtimeInstanceId: sessionId,
        threadId, externalSessionId: threadId, permissionProfile: "workspace_write", sandbox: "workspace-write" },
    };
    const stop = async () => {
      for (const agentName of [agentId, "writer"]) {
        await shutdownCodexAppServerAgent({ ...buildCodexEndpointSessionOptions(endpoint), agentName });
      }
    };
    try {
      const first = await ensureLocalSessionEndpointOnline(endpoint);
      const pid = (first.metadata?.codexAppServer as { pid: number }).pid;
      expect(pid).toBeGreaterThan(0);
      expect(isLocalAgentEndpointAlive(endpoint)).toBe(true);
      const other = { ...endpoint, metadata: { ...endpoint.metadata, threadId: "other" } };
      expect(isLocalAgentEndpointAlive(other)).toBe(false);
      await expect(ensureLocalSessionEndpointOnline(other)).rejects.toThrow("session_identity_mismatch");
      const result = await invokeLocalAgentEndpoint(endpoint, {
        id: "inv-qualified", origin: { source: "unknown" }, requesterId: "sender", requesterNodeId: "test-node", targetAgentId: agentId,
        action: "consult", task: "check", conversationId: "dm.sender.writer", messageId: "msg-check",
        ensureAwake: true, stream: false, createdAt: 1, timeoutMs: 5000,
        execution: { harness: "codex", targetSessionId: threadId, session: "existing" },
      });
      expect(result.externalSessionId).toBe(threadId);
      expect(result.output).toBe("Reply context observed");
      // A registered agent reports the same runtime evidence as a cardless one.
      expect(result.metadata).toMatchObject({ codexAppServer: { pid }, observedRuntime: { harness: "codex" } });
      expect(JSON.parse(readFileSync(fixture.observedContextPath, "utf8"))).toMatchObject({ pid, resumedSandbox: "workspace-write" });
      expect((await ensureLocalSessionEndpointOnline(endpoint)).metadata?.codexAppServer).toMatchObject({ pid });
      await stop();
      expect(isLocalAgentEndpointAlive(endpoint)).toBe(false);
      expect((await ensureLocalSessionEndpointOnline(endpoint)).externalSessionId).toBe(threadId);
    } finally { await stop(); }
  });

  const acpTestEnv = ["GROK_CLI_BIN", "CURSOR_CLI_BIN", "OPENCODE_BIN", "SCOUT_XAI_API_KEY", "CURSOR_API_KEY", "OPENSCOUT_NODE_ID"] as const;
  const savedAcpTestEnv = acpTestEnv.map((key) => [key, process.env[key]] as const);
  afterEach(() => {
    for (const [key, value] of savedAcpTestEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /**
   * One ACP agent for any harness binary. It logs what it was started with and
   * told to use. The adapters look in the home folder before PATH, so the
   * override must name the fake or the test would start the installed CLI.
   */
  function installFakeAcp(root: string, binary: string, override: "GROK_CLI_BIN" | "CURSOR_CLI_BIN" | "OPENCODE_BIN"): { log: () => string } {
    process.env[override] = join(root, binary);
    process.env.SCOUT_XAI_API_KEY = "test-key";
    process.env.CURSOR_API_KEY = "test-key";
    const logPath = join(root, `${binary}.log`);
    writeFileSync(join(root, binary), `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const log = (line) => appendFileSync(${JSON.stringify(logPath)}, line + "\\n");
log("start:role=" + (process.env.OPENSCOUT_CREW_ROLE ?? "none"));
process.on("exit", () => log("exit"));
process.on("SIGTERM", () => process.exit(0));
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: "xai.api_key" }, { id: "cursor_login" }] });
  else if (method === "session/new") reply({ sessionId: "native-acp-1", models: { currentModelId: "default" } });
  else if (method === "session/set_model") { log("model=" + params.modelId + " effort=" + params._meta?.reasoningEffort); reply({}); }
  else if (method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp ok" } } } }));
    reply({ stopReason: "end_turn" });
  } else reply({});
}
`, "utf8");
    chmodSync(join(root, binary), 0o755);
    process.env.PATH = `${root}:${originalPath ?? ""}`;
    return { log: () => existsSync(logPath) ? readFileSync(logPath, "utf8") : "" };
  }

  async function registerAcpAgent(root: string, input: Partial<Parameters<typeof startLocalAgent>[0]>) {
    process.env.OPENSCOUT_NODE_QUALIFIER = "test-node";
    // The worker is keyed by its endpoint, whose id includes the node id.
    process.env.OPENSCOUT_NODE_ID = "test-node";
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(root, "support");
    const project = join(root, "project");
    mkdirSync(join(project, ".git"), { recursive: true });
    const status = await startLocalAgent({ projectPath: project, agentName: "worker", ensureOnline: false, ...input });
    const binding = (await loadRegisteredLocalAgentBindings("test-node")).find((entry) => entry.agent.id === status.agentId)!;
    const invoke = (metadata: Record<string, unknown> = {}) => invokeLocalAgentEndpoint(binding.endpoint, {
      id: "inv-acp", requesterId: "peer", requesterNodeId: "test-node", targetAgentId: status.agentId,
      action: "consult", task: "check", ensureAwake: true, stream: false, createdAt: 1, timeoutMs: 5_000, metadata,
    });
    return { status, endpoint: binding.endpoint, invoke };
  }

  test("a registered Grok agent defaults to ACP with its role, model and effort, and keeps an explicit tmux", async () => {
    const root = mkdtempSync(join(tmpdir(), "openscout-grok-default-"));
    tempPaths.add(root);
    const grok = installFakeAcp(root, "grok", "GROK_CLI_BIN");
    const { status, invoke } = await registerAcpAgent(root, { harness: "grok", model: "grok-4.6", reasoningEffort: "low" });
    try {
      expect(status.transport).toBe("grok_acp");
      const result = await invoke({ crewRole: "reviewer" });
      expect(result).toMatchObject({ output: "acp ok", externalSessionId: "native-acp-1" });
      expect(grok.log()).toContain("start:role=reviewer");
      expect(grok.log()).toContain("model=grok-4.6 effort=low");
    } finally {
      await stopLocalAgent(status.agentId);
    }

    const config = (await getLocalAgentConfig(status.agentId))!;
    await updateLocalAgentConfig(status.agentId, { ...config, runtime: { ...config.runtime, transport: "tmux" } });
    expect((await getLocalAgentConfig(status.agentId))?.runtime.transport).toBe("tmux");
  });

  test.each([["cursor", "cursor-agent", "CURSOR_CLI_BIN"], ["opencode", "opencode", "OPENCODE_BIN"]] as const)(
    "stopping a registered %s agent ends its ACP worker", async (harness, binary, override) => {
      const root = mkdtempSync(join(tmpdir(), `openscout-${harness}-stop-`));
      tempPaths.add(root);
      const worker = installFakeAcp(root, binary, override);
      const { status, endpoint, invoke } = await registerAcpAgent(root, { harness });
      // Registered and idle: no process yet, and still alive until marked offline.
      expect(worker.log()).toBe("");
      expect(isLocalAgentEndpointAlive(endpoint)).toBe(true);
      expect(isLocalAgentEndpointAlive({ ...endpoint, state: "offline" })).toBe(false);

      expect((await invoke()).output).toBe("acp ok");
      expect(worker.log()).not.toContain("exit");
      await stopLocalAgent(status.agentId);
      for (let attempt = 0; attempt < 40 && !worker.log().includes("exit"); attempt += 1) await Bun.sleep(25);
      expect(worker.log()).toContain("exit");
    },
  );

  test("Codex broker invocation writes reply context outside the app-server driver", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-local-codex-reply-context-test-"));
    tempPaths.add(tempRoot);
    const supportDirectory = join(tempRoot, "support");
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = supportDirectory;
    const { executablePath, observedContextPath } = writeReplyContextAwareCodexExecutable(tempRoot);
    process.env.OPENSCOUT_CODEX_BIN = executablePath;

    const agentName = "codex-here";
    const sessionId = "attached-codex-reply-context";
    const cwd = process.cwd();
    const runtimeDirectory = join(supportDirectory, "runtime", "agents", agentName);
    const logsDirectory = join(runtimeDirectory, "logs");

    try {
      const endpoint = {
        ...promptEndpoint("codex_app_server"), agentId: agentName, cwd, projectRoot: cwd, sessionId,
        metadata: {
          agentName, source: "local-session", attachedTransport: "codex_app_server",
          threadId: "thread-reply-context-1", sessionBacked: true,
        },
      };
      const request: InvocationRequest = {
        id: "inv-reply-context", requesterId: "sender.agent", requesterNodeId: "node-1",
        targetAgentId: agentName, action: "consult", task: "observe reply context",
        conversationId: "dm.sender.codex", messageId: "msg-original",
        ensureAwake: true, stream: false, createdAt: 1, timeoutMs: 5_000,
      };
      const result = await invokeLocalAgentEndpoint(endpoint, request);

      expect(result.output).toBe("Reply context observed");
      expect(result.metadata?.scoutIntroduction).toEqual({
        sessionId: "thread-reply-context-1", harness: "codex", via: "codex_app_server", version: 1,
      });

      const observed = JSON.parse(readFileSync(observedContextPath, "utf8")) as {
        input: unknown;
        contextPath?: string;
        exists?: boolean;
        context?: {
          conversationId?: string;
          replyToMessageId?: string;
          replyPath?: string;
        } | null;
      };
      const expectedContextPath = join(runtimeDirectory, "scout-reply-context.json");
      expect(observed).not.toHaveProperty("resumedInstructions");
      expect(JSON.stringify(observed.input)).toContain("Scout connects agents");
      expect(JSON.stringify(observed.input)).not.toMatch(/ScoutReplyContext|msg-original|dm.sender.codex/);
      expect(observed.exists).toBe(true);
      expect(observed.contextPath).toBe(expectedContextPath);
      expect(observed.context).toMatchObject({
        conversationId: "dm.sender.codex",
        replyToMessageId: "msg-original",
        replyPath: "final_response",
      });
      expect(existsSync(expectedContextPath)).toBe(false);

      // The session keeps the introduction. The return address belongs to this turn alone.
      const next = promoteLocalEndpointProviderSession(endpoint, result);
      const follow = await invokeLocalAgentEndpoint(next, {
        ...request, id: "inv-follow", task: "one more", messageId: "msg-follow",
        requesterId: "other", conversationId: "dm.other.codex", execution: { session: "new" },
      });
      expect(follow.output).toBe("Reply context observed");
      const second = JSON.parse(readFileSync(observedContextPath, "utf8"));
      expect(JSON.stringify(second.input)).toContain("From @other through Scout. Your final answer is the reply.");
      expect(JSON.stringify(second.input)).not.toMatch(/Scout connects agents|msg-original|msg-follow/);
      expect(second.context).toMatchObject({ conversationId: "dm.other.codex", replyToMessageId: "msg-follow" });
      expect(existsSync(expectedContextPath)).toBe(false);
    } finally {
      await shutdownCodexAppServerAgent({
        agentName,
        sessionId,
        cwd,
        systemPrompt: "",
        runtimeDirectory,
        logsDirectory,
        threadId: "thread-reply-context-1",
        requireExistingThread: true,
        launchArgs: [],
        env: {
          OPENSCOUT_REPLY_CONTEXT_FILE: join(runtimeDirectory, "scout-reply-context.json"),
        },
      }, { resetThread: true }).catch(() => undefined);
    }
  });

  test("direct turns keep the payload, scope, work context and fork provenance", () => {
    const task = "/review\n```text\nTask:\nkeep this intact\n```";
    const request = { ...operatorTurn, requesterId: "reviewer", task, context: { focus: "routing" },
      execution: { session: "fork" as const, forkFromSessionId: "session-1" },
      metadata: { waitingOn: "design" } };
    const prompt = buildLocalAgentDirectInvocationPrompt("codex", request);
    expect(prompt.startsWith(task)).toBe(true);
    expect(prompt).toContain("Only edit files if explicitly requested");
    expect(prompt).toContain("design");
    expect(prompt).toContain("routing");
    expect(prompt).toContain("session-1");
    expect(buildLocalAgentDirectInvocationPrompt("codex", { ...request, action: "execute" }))
      .toContain("may edit the workspace");
    useTestOperatorIdentity("Arach", "arach");
    expect(buildLocalAgentDirectInvocationPrompt("codex", { ...operatorTurn, action: "wake" }))
      .toBe(operatorTurn.task + "\n\n(From @arach through Scout. FYI. No reply needed.)");
  });

  test("claude runtime launch args preapprove Scout MCP coordination tools", () => {
    const args = normalizeClaudeRuntimeLaunchArgs(["--model", "sonnet"]);

    expect(args).toEqual([
      "--model",
      "sonnet",
      "--allowedTools",
      DEFAULT_CLAUDE_SCOUT_ALLOWED_TOOLS.join(","),
    ]);
  });

  test("claude runtime launch args preserve explicit allowed tools", () => {
    const args = normalizeClaudeRuntimeLaunchArgs([
      "--allowedTools",
      "Read,Grep",
      "--model",
      "sonnet",
    ]);

    expect(args).toEqual([
      "--allowedTools",
      "Read,Grep",
      "--model",
      "sonnet",
    ]);
  });

  test("grok runtime launch args preapprove Scout MCP coordination tools", () => {
    const args = normalizeGrokRuntimeLaunchArgs(["--model", "grok-4.3"]);

    expect(args).toEqual([
      "--model",
      "grok-4.3",
      "--allowedTools",
      DEFAULT_CLAUDE_SCOUT_ALLOWED_TOOLS.join(","),
    ]);
  });

  test("grok runtime launch args preserve explicit allow rules", () => {
    const args = normalizeGrokRuntimeLaunchArgs([
      "--allow",
      "Read",
      "--model",
      "grok-4.3",
    ]);

    expect(args).toEqual([
      "--allow",
      "Read",
      "--model",
      "grok-4.3",
    ]);
  });
});

describe("terminal broker reply capture", () => {
  const invocation = {
    id: "inv-mini", requesterId: "arts-mini", requesterNodeId: "node-origin", targetAgentId: "session-mini",
    action: "consult", task: "smoke", ensureAwake: true, stream: false, createdAt: 10_000,
    conversationId: "chn-smoke", messageId: "msg-smoke",
  } as const;
  const input = { agentRuntimeId: "session-mini", invocation, flightId: "legacy-marker", askedAt: 10 };
  test("accepts a structured reply with no magic body marker", () => {
    const reply = { class: "agent", actorId: "session-mini", conversationId: "chn-smoke", replyToMessageId: "msg-smoke", body: "0.3.6-dev.3 mini", createdAt: 11_000 };
    expect(localAgentReplyFromSnapshot({ messages: { reply } }, input)).toBe("0.3.6-dev.3 mini");
    for (const patch of [{ actorId: "other" }, { replyToMessageId: "other" }, { conversationId: "other" }, { createdAt: 1 }, { body: "" }]) {
      expect(localAgentReplyFromSnapshot({ messages: { reply: { ...reply, ...patch } } }, input)).toBeNull();
    }
  });
  test("non-answer messages cannot satisfy structured or legacy replies or override a completed flight", () => {
    const flight = { invocationId: invocation.id, targetAgentId: input.agentRuntimeId, state: "completed", output: "actual final result", metadata: { completedByBrokerReply: true } };
    for (const messageClass of ["status", "log", "system", "artifact", undefined]) {
      for (const body of ["still working, not the answer", "[ask:legacy-marker] still working"]) {
        const reply = { class: messageClass, actorId: input.agentRuntimeId, conversationId: invocation.conversationId, replyToMessageId: invocation.messageId, body, createdAt: 9_000 };
        expect(localAgentReplyFromSnapshot({ messages: { reply } }, input)).toBeNull();
        expect(localAgentReplyFromSnapshot({ messages: { reply }, flights: { flight } }, input)).toBe("actual final result");
      }
    }
  });
  test("releases a tmux waiter from an authority-accepted flight without a local message copy", () => {
    const flight = { invocationId: "inv-mini", targetAgentId: "session-mini", state: "completed", output: "0.3.6-dev.3 mini", metadata: { completedByBrokerReply: true } };
    expect(localAgentReplyFromSnapshot({ messages: {}, flights: { flight } }, input)).toBe("0.3.6-dev.3 mini");
    for (const patch of [{ invocationId: "other" }, { targetAgentId: "other" }, { state: "running" }, { state: "failed" }, { metadata: {} }]) {
      expect(localAgentReplyFromSnapshot({ flights: { flight: { ...flight, ...patch } } }, input)).toBeNull();
    }
  });
  test("retains legacy tagged reply compatibility", () => {
    expect(localAgentReplyFromSnapshot({ messages: { reply: { class: "agent", actorId: "session-mini", body: "[ask:legacy-marker] done", createdAt: 11_000 } } }, input)).toBe("done");
  });
  test("a slow snapshot read skips one poll instead of failing the ask", async () => {
    const reply = { class: "agent", actorId: input.agentRuntimeId, conversationId: "chn-smoke", replyToMessageId: "msg-smoke", body: "done", createdAt: 11_000 };
    let reads = 0;
    const output = await waitForLocalAgentReply({
      ...input,
      timeoutSeconds: 5,
      readSnapshot: async () => {
        reads += 1;
        if (reads === 1) throw new DOMException("The operation timed out.", "TimeoutError");
        return { messages: { reply } };
      },
    });
    expect(output).toBe("done");
    expect(reads).toBe(2);
  });
  test("the session's own transcript answers when the worker posts no reply", async () => {
    const answers: Array<string | null> = [null, null, "It passes."];
    let reads = 0;
    const output = await waitForLocalAgentReply({
      ...input,
      timeoutSeconds: 5,
      readSnapshot: async () => ({ messages: {} }),
      transcriptReply: async () => answers[Math.min(reads++, answers.length - 1)]!,
    });
    expect(output).toBe("It passes.");
    expect(reads).toBe(3);
  });
  test("a turn the transcript shows was interrupted ends the wait with the reason", async () => {
    const interrupted = new DeliveryBlockedError({
      stage: "in_place_turn_aborted",
      summary: "its turn was interrupted before it answered.",
      message: "The turn was interrupted before it answered.",
    });
    await expect(waitForLocalAgentReply({
      ...input,
      timeoutSeconds: 5,
      readSnapshot: async () => ({ messages: {} }),
      transcriptReply: async () => { throw interrupted; },
    })).rejects.toBe(interrupted);
  });

  test("a reply the worker posts itself still wins, and a transcript that cannot be read is not an answer", async () => {
    const reply = { class: "agent", actorId: input.agentRuntimeId, conversationId: "chn-smoke", replyToMessageId: "msg-smoke", body: "posted", createdAt: 11_000 };
    let snapshots = 0;
    const output = await waitForLocalAgentReply({
      ...input,
      timeoutSeconds: 5,
      readSnapshot: async () => (snapshots++ === 0 ? { messages: {} } : { messages: { reply } }),
      transcriptReply: async () => { throw new Error("transcript moved"); },
    });
    expect(output).toBe("posted");
  });
});

describe("local agent reply cleanup", () => {
  test("strips ask ids and asker mentions from replies", () => {
    const cleaned = stripLocalAgentReplyMetadata(
      "[ask:flt-1] @hudson SHAPER_BROKER_OK",
      "flt-1",
      "hudson",
    );

    expect(cleaned).toBe("SHAPER_BROKER_OK");
  });
});

describe("local agent broker snapshots", () => {
  test("treats missing or malformed broker snapshot messages as empty", () => {
    expect(brokerSnapshotMessages(undefined)).toEqual([]);
    expect(brokerSnapshotMessages({})).toEqual([]);
    expect(brokerSnapshotMessages({ messages: null })).toEqual([]);
    expect(brokerSnapshotMessages({ messages: [] })).toEqual([]);
  });

  test("filters malformed broker snapshot messages", () => {
    expect(brokerSnapshotMessages({
      messages: {
        valid: {
          actorId: "agent-1",
          body: "ready",
          createdAt: 123,
        },
        missingBody: {
          actorId: "agent-2",
          createdAt: 124,
        },
        badTimestamp: {
          actorId: "agent-3",
          body: "bad",
          createdAt: "124",
        },
      },
    })).toEqual([
      {
        actorId: "agent-1",
        body: "ready",
        createdAt: 123,
      },
    ]);
  });

  test("bounds scope=conversations fallback with a positive since window when askedAt is omitted", async () => {
    const originalFetch = globalThis.fetch;
    const originalBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
    const originalSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
    const spineMessageQueries: string[] = [];
    const seenSnapshotPaths: string[] = [];
    process.env.OPENSCOUT_BROKER_URL = "https://broker.test:43110";
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(tmpdir(), `missing-local-agents-${Date.now()}.sock`);

    const nowMs = Date.now();
    const fullPage = Array.from({ length: 500 }, (_, index) => ({
      id: `msg-${index}`,
      conversationId: "chn-1",
      actorId: "agent-1",
      body: `line ${index}`,
      createdAt: nowMs,
    }));

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/messages") {
        return new Response(JSON.stringify(fullPage), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/v1/message") {
        spineMessageQueries.push(url.search);
        if (url.searchParams.get("before") !== "next page") {
          return Response.json({ items: [{ ...fullPage[0], createdAt: 1 }], hasMore: true, nextCursor: "next page" });
        }
        return new Response(JSON.stringify({
          items: [
            { id: "msg-old", conversationId: "chn-1", actorId: "agent-1", body: "stale", createdAt: 1_700_000_000_000 },
            { id: "msg-window", conversationId: "chn-1", actorId: "agent-1", body: "at-1700", createdAt: 1_700_000_009_500 },
            { id: "msg-fresh", conversationId: "chn-1", actorId: "agent-1", body: "recent", createdAt: nowMs },
          ],
          hasMore: false,
        }), {
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/v1/snapshot") {
        seenSnapshotPaths.push(url.pathname + url.search);
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    }) as typeof fetch;

    try {
      const snap1 = await readBrokerReplySnapshot({ agentRuntimeId: "agent-1" });
      expect(seenSnapshotPaths).toEqual([]);
      expect(spineMessageQueries).toHaveLength(2);
      expect(Object.keys((snap1 as { messages?: Record<string, unknown> }).messages ?? {})).toEqual(["msg-fresh"]);

      // When askedAt is supplied in epoch seconds, retain messages from askedAtMs - 1000 onward.
      const snap2 = await readBrokerReplySnapshot({ agentRuntimeId: "agent-1", askedAt: 1_700_000_010 });
      expect(seenSnapshotPaths).toEqual([]);
      expect(spineMessageQueries).toHaveLength(4);
      expect(Object.keys((snap2 as { messages?: Record<string, unknown> }).messages ?? {}).sort()).toEqual(["msg-fresh", "msg-window"]);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = originalBrokerUrl;
      if (originalSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = originalSocketPath;
    }
  });
});

describe("listArchivedLocalAgentIds", () => {
  function useIsolatedSupportDirectory(): string {
    const dir = mkdtempSync(join(tmpdir(), "openscout-support-"));
    tempPaths.add(dir);
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = dir;
    return dir;
  }

  test("returns an empty list when the registry is missing", async () => {
    useIsolatedSupportDirectory();
    expect(await listArchivedLocalAgentIds()).toEqual([]);
  });

  test("lists archived ids and sees registry rewrites through the memo", async () => {
    const dir = useIsolatedSupportDirectory();
    const registryPath = join(dir, "relay-agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        "alpha.node": { archivedAt: 1_700_000_000_000 },
        "bravo.node": {},
      },
    }), "utf8");

    expect(await listArchivedLocalAgentIds()).toEqual(["alpha.node"]);
    // Warm the memo, then rewrite the registry: the stat key (mtime + size)
    // must drop the cached parse so the new flags are seen.
    expect(await listArchivedLocalAgentIds()).toEqual(["alpha.node"]);
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        "alpha.node": {},
        "bravo.node": { archivedAt: 1_700_000_000_001 },
        "charlie.node": { archivedAt: "not-a-number" },
      },
    }), "utf8");
    expect(await listArchivedLocalAgentIds()).toEqual(["bravo.node"]);
  });
});

describe("waitForReadyComposer deadline", () => {
  const budget = { timeoutMs: 45_000, graceMs: 10_000, ceilingMs: 120_000, pollMs: 250 };

  function fakePane(captureTail: () => Promise<string>) {
    let now = 0;
    return {
      now,
      options: {
        sessionName: "sess",
        harnessLabel: "Claude Code",
        ...budget,
        isAlive: () => true,
        captureTail,
        isReady: (tail: string) => tail === "READY",
        sleep: async (ms: number) => { now += ms; },
        now: () => now,
      },
      elapsed: () => now,
    };
  }

  test("a pane that keeps printing past the timeout succeeds when it goes ready later", async () => {
    // Tail changes every poll — each change earns grace past its observation —
    // then the composer shows ready at 70 s, past the 45 s timeout.
    let polls = 0;
    const pane = fakePane(async () => paneNow() < 70_000 ? `boot-${"abcdefghijklmnopqrstuvwxyz"[polls++ % 26]}` : "READY");
    function paneNow() { return pane.options.now(); }
    await expect(waitForReadyComposer(pane.options)).resolves.toBeUndefined();
    expect(pane.elapsed()).toBeGreaterThanOrEqual(70_000);
  });

  test("a burst of redraws near the deadline buys one grace window, not the ceiling", async () => {
    // The tail changes on every poll through the 45 s timeout, then freezes.
    // Banking grace would stack ~180 × 10 s and pin the deadline at the 120 s
    // ceiling; grace following the last change buys exactly one grace window.
    let polls = 0;
    const pane = fakePane(async () => (
      paneNow() < 45_000 ? `boot-${"abcdefghijklmnopqrstuvwxyz"[polls++ % 26]}` : "frozen"
    ));
    function paneNow() { return pane.options.now(); }
    await expect(waitForReadyComposer(pane.options))
      .rejects.toThrow("did not show a ready Claude Code composer within 55000ms");
    expect(pane.elapsed()).toBe(55_000);
  });

  test("a spinner-and-clock pane is treated as frozen and fails at the timeout", async () => {
    // Spinner frames and an advancing clock change every poll but are not
    // progress — normalized away before the change check.
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    let polls = 0;
    const pane = fakePane(async () => {
      const seconds = polls++;
      const clock = `12:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
      return `\x1b[2K${frames[seconds % frames.length]} waiting ${clock} (${seconds}s)`;
    });
    await expect(waitForReadyComposer(pane.options))
      .rejects.toThrow("did not show a ready Claude Code composer within 45000ms");
    expect(pane.elapsed()).toBe(45_000);
  });

  test("a bare N/M progress counter keeps earning grace until ready", async () => {
    // "Loading 5/70" changes every poll — bare counters are real progress, not
    // noise, so grace keeps extending and readiness at 70 s lands.
    let polls = 0;
    const pane = fakePane(async () =>
      paneNow() < 70_000 ? `Loading ${polls++ % 71}/70` : "READY"
    );
    function paneNow() { return pane.options.now(); }
    await expect(waitForReadyComposer(pane.options)).resolves.toBeUndefined();
    expect(pane.elapsed()).toBeGreaterThanOrEqual(70_000);
  });

  test("a pane frozen at the same tail fails at the timeout", async () => {
    const pane = fakePane(async () => "frozen");
    await expect(waitForReadyComposer(pane.options))
      .rejects.toThrow("did not show a ready Claude Code composer within 45000ms");
    expect(pane.elapsed()).toBe(45_000);
  });

  test("a pane that never stops changing fails at the absolute ceiling", async () => {
    let polls = 0;
    const pane = fakePane(async () => `tick-${"abcdefghijklmnopqrstuvwxyz"[polls++ % 26]}`);
    await expect(waitForReadyComposer(pane.options))
      .rejects.toThrow("did not show a ready Claude Code composer within 120000ms");
    expect(pane.elapsed()).toBe(120_000);
  });

  test("a pane that exits before going ready fails immediately", async () => {
    const pane = fakePane(async () => "booting");
    let alive = true;
    pane.options.isAlive = () => {
      const was = alive;
      alive = false;
      return was;
    };
    await expect(waitForReadyComposer(pane.options))
      .rejects.toThrow("exited before Claude Code was ready");
  });

  test("a blocking dialog fails on the first poll instead of waiting out the deadline", async () => {
    const pane = fakePane(async () => "TRUST");
    await expect(waitForReadyComposer({
      ...pane.options,
      isReady: () => true,
      blockingDialog: (tail) => tail === "TRUST" ? "Claude Code is waiting on its folder-trust prompt." : null,
    })).rejects.toThrow("tmux session sess: Claude Code is waiting on its folder-trust prompt.");
    expect(pane.elapsed()).toBe(0);
  });
});

test("canonical task images expose authorized attachment reads instead of invented public URLs", () => {
  const prompt = buildLocalAgentNudge("worker", {
    id: "inv-image", requesterId: "operator", requesterNodeId: "node", targetAgentId: "worker", action: "consult",
    task: "Inspect this evidence", messageId: "msg-image", conversationId: "conversation", ensureAwake: true, stream: false, createdAt: 1,
    context: { scoutMessageAttachments: [{ id: "image", mediaType: "image/png", blob: { sha256: "a".repeat(64), mediaType: "image/png", byteSize: 8 },
      conversationId: "conversation", messageId: "msg-image" }] },
  }, "flight-image");
  expect(prompt).toContain("attachment_read");
  expect(prompt).toContain('"messageId":"msg-image"');
  expect(prompt).toContain('"conversationId":"conversation"');
  expect(prompt).not.toContain("/api/blobs/");
});

describe("a session Scout continues itself", () => {
  const twoHours = 2 * 60 * 60_000;

  test("is waited on for the whole turn when its answer is read from the transcript", () => {
    // Nothing reads the transcript after the wait ends, so the short wait would lose the answer.
    expect(continuedSessionReplyWaitSeconds({ transcriptRead: true, transcriptWaitMs: twoHours })).toBe(7_200);
    expect(continuedSessionReplyWaitSeconds({ timeoutMs: 60_000, transcriptRead: true, transcriptWaitMs: twoHours })).toBe(7_200);
    expect(continuedSessionReplyWaitSeconds({ timeoutMs: 3 * twoHours, transcriptRead: true, transcriptWaitMs: twoHours })).toBe(21_600);
  });

  test("keeps the sender's wait when the worker replies through Scout", () => {
    expect(continuedSessionReplyWaitSeconds({ transcriptRead: false, transcriptWaitMs: twoHours })).toBe(300);
    expect(continuedSessionReplyWaitSeconds({ timeoutMs: 5_000, transcriptRead: false, transcriptWaitMs: twoHours })).toBe(30);
    expect(continuedSessionReplyWaitSeconds({ timeoutMs: 90_000, transcriptRead: false, transcriptWaitMs: twoHours })).toBe(90);
  });

  test("an ask already typed where the session was open is only watched, and a held one is not", () => {
    expect(flatSessionWasTypedInPlace(null)).toBe(false);
    expect(flatSessionWasTypedInPlace({ phase: "held", since: 1 })).toBe(false);
    const place = { via: "scout-app", location: "the ChatGPT app", transcriptOffset: 10 } as const;
    expect(flatSessionWasTypedInPlace({ phase: "typing", since: 1, at: 2, ...place })).toBe(true);
    expect(flatSessionWasTypedInPlace({ phase: "typed", since: 1, at: 2, ...place })).toBe(true);
  });
});

describe("claudeInstanceScoutMcpArgs", () => {
  const cli = "'/opt/bin/bun' '/repo/packages/cli/src/main.ts'";

  test("a non-prod instance gives its Claude agents a scout MCP that reaches it", () => {
    const args = claudeInstanceScoutMcpArgs({ OPENSCOUT_INSTANCE: "dev-board" }, cli);
    expect(args[0]).toBe("--mcp-config");
    expect(JSON.parse(args[1]!)).toEqual({
      mcpServers: {
        scout: {
          type: "stdio",
          command: "/bin/sh",
          args: ["-c", `exec ${cli} mcp`],
          env: { OPENSCOUT_CLIENT_INSTANCE: "dev-board" },
        },
      },
    });
  });

  test("prod agents keep the user's shared scout MCP", () => {
    expect(claudeInstanceScoutMcpArgs({}, cli)).toEqual([]);
    expect(claudeInstanceScoutMcpArgs({ OPENSCOUT_INSTANCE: "prod" }, cli)).toEqual([]);
  });

  test("an agent's own MCP config, or no runtime CLI, adds nothing", () => {
    const env = { OPENSCOUT_INSTANCE: "dev-board" };
    expect(claudeInstanceScoutMcpArgs(env, cli, ["--mcp-config", "/tmp/mcp.json"])).toEqual([]);
    expect(claudeInstanceScoutMcpArgs(env, cli, ["--mcp-config=/tmp/mcp.json"])).toEqual([]);
    expect(claudeInstanceScoutMcpArgs(env, cli, ["--strict-mcp-config"])).toEqual([]);
    expect(claudeInstanceScoutMcpArgs(env, null)).toEqual([]);
  });
});

describe("tmux reply exit confirmation", () => {
  test("a timeout after a miss is not an exit; two confirmed misses are", async () => {
    const { tmuxSessionAbsent } = await import("./system-probes/tmux.js");
    const { ProbeCommandError } = await import("./system-probes/exec.js");
    const missing = new ProbeCommandError("missing", { code: "exit", exitCode: 1, stderr: "can't find session: test" });
    const timeout = new ProbeCommandError("timeout", { code: "timeout" });
    const errors = [missing, timeout, missing, missing];
    const check = () => tmuxReplyExitError("test", "worker", join(tmpdir(), crypto.randomUUID()),
      name => tmuxSessionAbsent(name, async () => { throw errors.shift(); }));
    expect(await check()).toBeNull();
    expect(await check()).toBe("tmux session test exited before worker replied.");
  });

  test("new stdout during confirmation vetoes exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reply-log-"));
    const log = join(dir, "stdout.log");
    let probes = 0;
    try {
      expect(await tmuxReplyExitError("test", "worker", log, async () => {
        if (++probes === 2) writeFileSync(log, "progress");
        return true;
      })).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
