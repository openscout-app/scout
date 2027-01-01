// Reusable zero-LLM Mock Stack for both CLI/broker E2E tests and Scout Web / Electron UI testing.
// Boots 1 or 2 real Scout v2 HTTP + SSE + Ed25519 Mesh nodes wired to real-stdio subprocess mocks
// for ALL four transport families (Claude stream-json, Codex app-server, ACP JSON-RPC, Pi RPC).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAcpAdapter } from "../packages/agent-sessions/src/index.js";
import { startServer, type RunningServer } from "../packages/core/src/index.js";
import {
  createMeshHttpHandler,
  generateMeshIdentity,
  MeshForwarder,
  MeshSessionResolver,
  type MeshIdentity,
} from "../packages/mesh/src/index.js";
import {
  acpPlugin,
  claudePlugin,
  codexPlugin,
  createScoutRuntime,
  piPlugin,
  type ScoutRuntime,
} from "../packages/adapters/src/index.js";

const TESTING_DIR = resolve(import.meta.dir, "../packages/adapters/src/testing");
export const MOCK_CLAUDE_BIN = join(TESTING_DIR, "mock-claude-cli.ts");
export const MOCK_CODEX_BIN = join(TESTING_DIR, "mock-codex-app-server.ts");
export const MOCK_ACP_BIN = join(TESTING_DIR, "mock-acp-cli.ts");
export const MOCK_PI_BIN = join(TESTING_DIR, "mock-pi-rpc.ts");

for (const bin of [MOCK_CLAUDE_BIN, MOCK_CODEX_BIN, MOCK_ACP_BIN, MOCK_PI_BIN]) {
  chmodSync(bin, 0o755);
}

/**
 * Produces an isolated env overlay (`SCOUT_MOCK_HARNESSES=1`) that points Scout's
 * real unmodified adapters at deterministic real-stdio wire mocks for UI / E2E runs.
 */
export function buildMockHarnessEnv(rootDir: string): {
  readonly env: Record<string, string>;
  readonly binDir: string;
  readonly claudeDir: string;
  readonly codexHome: string;
} {
  const binDir = join(rootDir, "mock-bin");
  const claudeDir = join(rootDir, ".claude");
  const codexHome = join(rootDir, ".codex");
  const claudeState = join(rootDir, "state-claude");
  const codexState = join(rootDir, "state-codex");
  const piState = join(rootDir, "state-pi");

  for (const d of [binDir, claudeDir, codexHome, claudeState, codexState, piState]) {
    mkdirSync(d, { recursive: true });
  }

  // Symlink `pi` so PiAdapter's spawnHarnessProcess("pi", ...) resolves cleanly with zero adapter changes.
  const piLink = join(binDir, "pi");
  if (!existsSync(piLink)) {
    symlinkSync(MOCK_PI_BIN, piLink);
  }

  return {
    binDir,
    claudeDir,
    codexHome,
    env: {
      SCOUT_MOCK_HARNESSES: "1",
      OPENSCOUT_CLAUDE_BIN: MOCK_CLAUDE_BIN,
      OPENSCOUT_CODEX_BIN: MOCK_CODEX_BIN,
      OPENSCOUT_PI_BIN: MOCK_PI_BIN,
      SCOUT_MOCK_CLAUDE_STATE_DIR: claudeState,
      SCOUT_MOCK_CODEX_STATE_DIR: codexState,
      SCOUT_MOCK_PI_STATE_DIR: piState,
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexHome,
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
    },
  };
}

export interface MockStackNode {
  readonly nodeId: string;
  readonly baseUrl: string;
  readonly runtime: ScoutRuntime;
  readonly server: RunningServer;
  readonly identity: MeshIdentity;
  readonly claudeDir: string;
  readonly codexHome: string;
}

export interface MockStack {
  readonly rootDir: string;
  readonly projectDir: string;
  readonly alpha: MockStackNode;
  readonly beta: MockStackNode | null;
  readonly mockEnv: Readonly<Record<string, string>>;
  shutdown(): Promise<void>;
}

export interface MockStackOptions {
  readonly withPeer?: boolean;
}

async function bootNode(
  nodeId: string,
  rootDir: string,
  claudeDir: string,
  codexHome: string,
): Promise<MockStackNode> {
  const identity = generateMeshIdentity(nodeId);
  const forwarder = new MeshForwarder({ identity });
  const runtime = createScoutRuntime({
    localNodeId: nodeId,
    storePath: join(rootDir, `${nodeId}.sqlite`),
    forwarder,
    plugins: [
      claudePlugin({
        provider: { claudeDir },
        channel: { socketDir: join(rootDir, `${nodeId}-cc-sock`) },
      }),
      codexPlugin({
        provider: { codexHome },
      }),
      acpPlugin({
        harness: "kimi",
        adapterId: "kimi-acp",
        binaryCheck: { command: MOCK_ACP_BIN },
        factory: (cfg) =>
          createAcpAdapter({
            ...cfg,
            options: { ...cfg.options, adapterType: "kimi-acp", command: MOCK_ACP_BIN, args: [], requireAuth: false },
          }),
      }),
      piPlugin(),
    ],
  });
  runtime.registry.registerResolver(new MeshSessionResolver(runtime.store));

  const meshHandler = createMeshHttpHandler({
    identity,
    pipeline: runtime.pipeline,
  });

  const server = await startServer({
    pipeline: runtime.pipeline,
    hostname: "127.0.0.1",
    port: 0,
    extraHandlers: [meshHandler],
  });

  return {
    nodeId,
    baseUrl: server.url,
    runtime,
    server,
    identity,
    claudeDir,
    codexHome,
  };
}

/**
 * Boots an isolated 1-node or 2-node (Ed25519 mesh-paired) Scout v2 stack backed by
 * real-stdio wire mocks for Claude, Codex, ACP, and Pi. Cleans up all env vars,
 * sockets, subprocesses, and temp directories on `shutdown()`.
 */
export async function createMockStack(options: MockStackOptions = {}): Promise<MockStack> {
  const rootDir = mkdtempSync(join(tmpdir(), "scout-mock-stack-"));
  const projectDir = join(rootDir, "workspace");
  mkdirSync(projectDir, { recursive: true });

  const { env, claudeDir, codexHome } = buildMockHarnessEnv(rootDir);
  const prevEnv: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    prevEnv[k] = process.env[k];
    process.env[k] = v;
  }

  const alpha = await bootNode("alpha", rootDir, claudeDir, codexHome);
  let beta: MockStackNode | null = null;

  if (options.withPeer) {
    const betaClaudeDir = join(rootDir, "beta-.claude");
    const betaCodexHome = join(rootDir, "beta-.codex");
    mkdirSync(betaClaudeDir, { recursive: true });
    mkdirSync(betaCodexHome, { recursive: true });
    beta = await bootNode("beta", rootDir, betaClaudeDir, betaCodexHome);

    alpha.runtime.store.upsertPeer({
      nodeId: beta.nodeId,
      label: "Beta Mock Peer",
      baseUrl: beta.baseUrl,
      keyId: beta.identity.keyId,
      publicKey: beta.identity.publicKey,
      trustState: "trusted",
    });
    beta.runtime.store.upsertPeer({
      nodeId: alpha.nodeId,
      label: "Alpha Mock Peer",
      baseUrl: alpha.baseUrl,
      keyId: alpha.identity.keyId,
      publicKey: alpha.identity.publicKey,
      trustState: "trusted",
    });
  }

  return {
    rootDir,
    projectDir,
    alpha,
    beta,
    mockEnv: env,
    async shutdown(): Promise<void> {
      await alpha.server.stop().catch(() => {});
      await alpha.runtime.shutdown().catch(() => {});
      if (beta) {
        await beta.server.stop().catch(() => {});
        await beta.runtime.shutdown().catch(() => {});
      }
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
