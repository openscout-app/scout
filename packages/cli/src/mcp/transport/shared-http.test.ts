import { required } from "../../lib/shared/errors.ts";
import { BrokerRequestReceipts } from "../../../../runtime/src/broker-request-receipts.ts";
import { sharedMcpDiagnosticsHeaders, probeSharedMcpServer } from "@openscout/runtime/extensions";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SCOUT_MCP_LOCAL_DEFAULT_TOOLS } from "@openscout/protocol";
import { resolveLocalMcpProfile } from "../local-tool-profile.ts";
import { createSharedScoutTools } from "./shared-tools.ts";
import { codexThreadIdFromMeta, codexTurnIdFromMeta, findCodexRollout, readCodexRolloutCwd, uuidV7Time } from "./codex-threads.ts";
import { parseLinuxPeerEnvironment, parseLsofPeer, parseProcArgs2, readProcessEnvironment, resolvePeerIdentity, withoutInheritedSession, type PeerIdentity } from "./peer-process.ts";
import { directoryAgentSenderId } from "../../lib/core/broker/sender.ts";
import { runtimeMismatch } from "./runtime-match.ts";
import { createLagSampler, openEventStream, RUNTIME_KEYS, sessionEnvironment, startSharedScoutMcpServer, type SharedMcpServerHandle } from "./shared-http.ts";

const THREAD = "01a1de30-0d85-7523-91ab-a55828c0e4ac";
const OTHER_THREAD = "01a1de30-2422-7520-8aaa-30d696b4c9ea";

/** The metadata codex-cli 0.169 puts on a tools/call (trimmed). */
function codexMeta(threadId: string, turnId: string) {
  return {
    callId: "exec-1",
    "x-codex-turn-metadata": { session_id: threadId, thread_id: threadId, turn_id: turnId, model: "m", codex_version: "0.169.0" },
    threadId,
    sessionId: threadId,
    progressToken: 1,
  };
}

function localDay(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())}`;
}

/** Writes a thread's rollout where Codex files it, by the date in the thread id. */
function writeRollout(home: string, threadId: string, lines: string[]): string {
  const directory = join(home, "sessions", localDay(required(uuidV7Time(threadId), "uuidV")));
  mkdirSync(directory, { recursive: true });
  const rollout = join(directory, `rollout-2026-11-15T01-00-00-${threadId}.jsonl`);
  writeFileSync(rollout, lines.join("\n"));
  return rollout;
}

/** A CODEX_HOME holding one rollout for THREAD: started in /work/start, latest turn in `turnCwd`. */
function codexHomeWithRollout(turnCwd: string): { home: string; rollout: string } {
  const home = mkdtempSync(join(tmpdir(), "scout-codex-home-"));
  const rollout = writeRollout(home, THREAD, [
    JSON.stringify({ type: "session_meta", payload: { id: THREAD, cwd: "/work/start" } }),
    JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-1", cwd: "/work/first-turn" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message" } }),
    JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-2", cwd: turnCwd } }),
    "",
  ]);
  return { home, rollout };
}

function stubIdentity(overrides: Partial<PeerIdentity> = {}): (pid: number) => Promise<PeerIdentity> {
  return async (pid) => ({
    pid, harnessPid: pid, harness: "codex", processName: "codex", sessionId: null, cwd: "/work/app-server",
    env: { HOME: "/h", PATH: process.env.PATH ?? "" }, ...overrides,
  });
}

/** A runtime that answers every request and records each POST body. */
function recordingRuntime() {
  const bodies: { caption: string; caller: { actorId: string; metadata: { sessionId: string; harness: string }; currentDirectory: string } }[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (request) => {
      if (request.method === "POST") bodies.push(await request.json());
      return Response.json({ ok: true });
    },
  });
  return { bodies, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

async function connectClient(url: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  return { client, transport };
}

function rpc(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

function waitUntil(predicate: () => boolean, timeoutMs = 3_000, intervalMs = 10): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (predicate()) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(poll, intervalMs);
    };
    poll();
  });
}

function procArgs(argv: string[], env: string[]): Uint8Array {
  const encoder = new TextEncoder();
  const parts = [encoder.encode("/usr/bin/tool\0\0\0"), ...argv.map((a) => encoder.encode(`${a}\0`)), ...env.map((e) => encoder.encode(`${e}\0`)), encoder.encode("\0")];
  const size = 4 + parts.reduce((n, p) => n + p.length, 0);
  const buffer = new Uint8Array(size);
  new DataView(buffer.buffer).setInt32(0, argv.length, true);
  let offset = 4;
  for (const part of parts) { buffer.set(part, offset); offset += part.length; }
  return buffer;
}

describe("peer process lookup", () => {
  test("parses KERN_PROCARGS2, keeping values with spaces and equals signs", () => {
    const parsed = parseProcArgs2(procArgs(["tool", "--flag=a b"], ["HOME=/Users/x", "SUPPORT=/Library/Application Support/X", "Q=a=b"]));
    expect(parsed.argv).toEqual(["tool", "--flag=a b"]);
    expect(parsed.env).toEqual({ HOME: "/Users/x", SUPPORT: "/Library/Application Support/X", Q: "a=b" });
  });

  test("reads only session hints from a Linux environ block", () => {
    expect(parseLinuxPeerEnvironment("PWD=/work dir\0CODEX_THREAD_ID=a=b\0UNRELATED=private\0broken\0"))
      .toEqual({ PWD: "/work dir", CODEX_THREAD_ID: "a=b" });
  });

  test("picks the client end of a loopback socket pair from lsof output", () => {
    const output = ["p100", "n127.0.0.1:43198->127.0.0.1:52001", "p200", "n127.0.0.1:52001->127.0.0.1:43198", ""].join("\n");
    expect(parseLsofPeer(output, 52001)).toBe(200);
    // Both ends in one process.
    expect(parseLsofPeer(["p100", "n127.0.0.1:43198->127.0.0.1:52002", "n127.0.0.1:52002->127.0.0.1:43198"].join("\n"), 52002)).toBe(100);
    expect(parseLsofPeer("p100\nn127.0.0.1:1->127.0.0.1:2\n", 52003)).toBeNull();
  });

  test.if(process.platform === "darwin" || process.platform === "linux")("reads this process's own environment", async () => {
    const env = await readProcessEnvironment(process.pid);
    expect(env?.HOME).toBe(process.env.HOME);
  });

  test.if(process.platform === "darwin" || process.platform === "linux")("a session id in a non-harness process's own environment names it", async () => {
    // Same precedence as the stdio server: OPENSCOUT_SESSION_ID, then
    // CODEX_THREAD_ID, then CLAUDE_CODE_SESSION_ID. Start from a clean slate.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE_|CODEX_|OPENSCOUT_SESSION_ID$)/.test(k)));
    // Not /bin/sleep: macOS hides the environment of its own platform binaries.
    const proc = Bun.spawn([process.execPath, "-e", "process.stdout.write('ready\\n'); await Bun.sleep(5000)"], {
      env: { ...env, CLAUDE_CODE_SESSION_ID: "own-session" },
      stdout: "pipe",
    });
    try {
      const reader = proc.stdout.getReader();
      await reader.read();
      reader.releaseLock();
      const identity = await resolvePeerIdentity(proc.pid);
      expect(identity.sessionId).toBe("own-session");
      expect(identity.harnessPid).toBe(proc.pid);
    } finally {
      proc.kill();
    }
  }, 15_000);
});

describe("session environment", () => {
  test("drops the shared process's own session keys and takes the peer's", () => {
    const env = sessionEnvironment(
      { HOME: "/h", OPENSCOUT_BROKER_URL: "http://runtime", OPENSCOUT_AGENT: "server-agent", CLAUDE_CODE_SESSION_ID: "server-session", TMUX_PANE: "%1", REX_SESSION: "daemon-session", REX_BLOCK: "daemon-block" },
      { CLAUDE_CODE_SESSION_ID: "peer-session", PWD: "/p", REX_SESSION: "peer-session" },
    );
    expect(env).toEqual({ HOME: "/h", OPENSCOUT_BROKER_URL: "http://runtime", CLAUDE_CODE_SESSION_ID: "peer-session", PWD: "/p", REX_SESSION: "peer-session" });
  });

  test("withoutInheritedSession strips parent Codex alias, crew role, traceparent, and attribution key for child harnesses", () => {
    const cleaned = withoutInheritedSession({
      HOME: "/h",
      CODEX_THREAD_ID: "parent-codex",
      OPENSCOUT_CODEX_THREAD_ID: "parent-codex-alias",
      OPENSCOUT_CREW_ROLE: "parent-role",
      OPENSCOUT_ATTRIBUTION_KEY_FILE: "/tmp/parent.key",
      TRACEPARENT: "00-parent-01",
      TRACESTATE: "k=v",
      SHELLEY_CONVERSATION_ID: "parent-shelley",
      CLAUDE_CODE_REMOTE_SESSION_ID: "parent-remote",
      CUSTOM_KEEP: "1",
    });
    expect(cleaned).toEqual({ HOME: "/h", CUSTOM_KEEP: "1" });
  });

  test("the server's runtime wins over the one a session names", () => {
    const env = sessionEnvironment(
      { OPENSCOUT_BROKER_URL: "http://runtime", OPENSCOUT_WEB_PORT: "1" },
      { OPENSCOUT_BROKER_URL: "http://other", OPENSCOUT_WEB_PORT: "2", OPENSCOUT_AGENT: "peer" },
    );
    expect(env).toEqual({ OPENSCOUT_BROKER_URL: "http://runtime", OPENSCOUT_WEB_PORT: "1", OPENSCOUT_AGENT: "peer" });
  });

  test("strips OPENSCOUT_CODEX_THREAD_ID, crew role, traceparent, and attribution key from launcher env", () => {
    const base: NodeJS.ProcessEnv = {
      HOME: "/h",
      OPENSCOUT_BROKER_URL: "http://runtime",
      OPENSCOUT_CODEX_THREAD_ID: "launcher-codex-thread",
      OPENSCOUT_CREW_ROLE: "launcher-role",
      TRACEPARENT: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      TRACESTATE: "vendor=launcher",
      OPENSCOUT_ATTRIBUTION_KEY_FILE: "/tmp/launcher-key.pem",
      SHELLEY_CONVERSATION_ID: "launcher-shelley",
    };
    const claudePeer = sessionEnvironment(base, { CLAUDE_CODE_SESSION_ID: "peer-claude" });
    expect(claudePeer).toEqual({
      HOME: "/h",
      OPENSCOUT_BROKER_URL: "http://runtime",
      CLAUDE_CODE_SESSION_ID: "peer-claude",
    });
    const anonPeer = sessionEnvironment(base, {});
    expect(anonPeer).toEqual({
      HOME: "/h",
      OPENSCOUT_BROKER_URL: "http://runtime",
    });
  });
});

describe("shared tool definitions", () => {
  test("nothing that names a session is read while the shared tools are built", () => {
    const tools = createSharedScoutTools({ HOME: "/h", PATH: process.env.PATH });
    const nonRuntimeReads = [...tools.buildTimeReads].filter((key) => !RUNTIME_KEYS.test(key));
    expect(nonRuntimeReads).toEqual([]);
    expect(tools.methods).toContain("tools/call");
  });

  test("contaminated launcher env never leaks into session_rename(self=true), show visibility (omitting options.env), or per-session identity", async () => {
    const recorded: Array<{ path: string; body: { caption: string; caller: { actorId: string; currentDirectory: string } }; signed: boolean }> = [];
    const keyDir = mkdtempSync(join(tmpdir(), "scout-shared-attr-key-"));
    const keyPath = join(keyDir, "launcher.key");
    writeFileSync(keyPath, "a1".repeat(32), { mode: 0o600 });
    const prevKey = process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE;
    process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE = keyPath;
    const runtime = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/v1/node") {
          return Response.json({ card: { keyId: "b".repeat(64) } });
        }
        const body = request.method === "POST" ? await request.json() : null;
        recorded.push({ path: url.pathname, body, signed: Boolean(request.headers.get("x-openscout-local-admin")) });
        return Response.json({ ok: true, id: "16c752aa-0060-42f5-911b-b5ca75b63bb5", removed: true, dryRun: true, count: 1, changed: true, name: body?.name ?? null });
      },
    });
    try {
      const runtimeUrl = `http://127.0.0.1:${runtime.port}`;
      const contaminatedServerEnv: NodeJS.ProcessEnv = {
        HOME: "/h",
        PATH: process.env.PATH,
        OPENSCOUT_BROKER_URL: runtimeUrl,
        OPENSCOUT_CODEX_THREAD_ID: "launcher-codex-thread",
        OPENSCOUT_CREW_ROLE: "launcher-role",
        OPENSCOUT_ATTRIBUTION_KEY_FILE: keyPath,
        TRACEPARENT: "00-launcher-trace-01",
      };
      const tools = createSharedScoutTools(contaminatedServerEnv, resolveLocalMcpProfile("full"));
      const connect = async (name: string, peerEnv: Record<string, string>, currentDirectory: string) => {
        const server = tools.connect({
          env: sessionEnvironment(contaminatedServerEnv, peerEnv),
          currentDirectory,
          scope: { lifetime: new AbortController().signal, flights: new Set<string>(), notify: async () => {} },
        });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(b);
        const client = new Client({ name, version: "0" });
        await client.connect(a);
        return client;
      };

      const [claude, anon, alpha, beta] = await Promise.all([
        connect("claude-peer", { CLAUDE_CODE_SESSION_ID: "peer-claude-123" }, "/work/claude-proj"),
        connect("anon-peer", {}, "/work/anon-proj"),
        connect("alpha", { OPENSCOUT_AGENT: "operator" }, "/work/alpha-repo"),
        connect("beta", { OPENSCOUT_AGENT: "operator" }, "/work/beta-repo"),
      ]);

      // Claude peer calling session_rename(self=true) must target Claude, never the launcher's Codex thread.
      const claudeRename = await claude.callTool({ name: "session_rename", arguments: { self: true, name: "my claude" } });
      expect(claudeRename.isError).toBeFalsy();
      const renameCall = recorded.find((r) => r.path.includes("session-names"));
      expect(renameCall?.body).toMatchObject({ harness: "claude", nativeSessionId: "peer-claude-123", name: "my claude" });
      expect(renameCall?.signed).toBe(false);

      // Anonymous peer must NOT inherit the launcher's Codex thread.
      const anonRename = await anon.callTool({ name: "session_rename", arguments: { self: true, name: "oops" } });
      expect(anonRename.isError).toBe(true);

      // Shared write path omitting options.env (show-visibility.ts) must NOT pick up process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE.
      const visRes = await alpha.callTool({
        name: "show",
        arguments: { remove: "16c752aa-0060-42f5-911b-b5ca75b63bb5", dryRun: true },
      });
      expect(visRes.isError).toBeFalsy();
      const visCall = recorded.find((r) => r.path.includes("/visibility"));
      expect(visCall?.signed).toBe(false);

      // Per-session caller attribution on /v1/shows uses each session's own workspace directory and stays unsigned.
      const [alphaShow, betaShow] = await Promise.all([
        alpha.callTool({ name: "show", arguments: { path: "/work/alpha-repo/shot.png", caption: "from-alpha" } }),
        beta.callTool({ name: "show", arguments: { path: "/work/beta-repo/shot.png", caption: "from-beta" } }),
      ]);
      expect(alphaShow.isError).toBeFalsy();
      expect(betaShow.isError).toBeFalsy();
      const shows = recorded.filter((r) => r.path === "/v1/shows").map((r) => [r.body.caption, r.body.caller.actorId, r.body.caller.currentDirectory, r.signed]).sort();
      expect(shows).toEqual([
        ["from-alpha", directoryAgentSenderId("/work/alpha-repo", contaminatedServerEnv), "/work/alpha-repo", false],
        ["from-beta", directoryAgentSenderId("/work/beta-repo", contaminatedServerEnv), "/work/beta-repo", false],
      ]);

      await Promise.all([claude.close(), anon.close(), alpha.close(), beta.close()]);
    } finally {
      if (prevKey === undefined) delete process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE;
      else process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE = prevKey;
      rmSync(keyDir, { recursive: true, force: true });
      runtime.stop(true);
    }
  });

  test("concurrent calls on two connections each see their own session", async () => {
    // The runtime holds every request open and records what each call sent,
    // so calls from both connections are suspended at the same time.
    const bodies: { caption: string; caller: { actorId: string; metadata: { sessionId: string; harness: string }; currentDirectory: string } }[] = [];
    let open = 0;
    let maxOpen = 0;
    const runtime = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: async (request) => {
        open += 1; maxOpen = Math.max(maxOpen, open);
        if (request.method === "POST") bodies.push(await request.json());
        await Bun.sleep(150);
        open -= 1;
        return Response.json({ ok: true });
      },
    });
    try {
      const runtimeUrl = `http://127.0.0.1:${runtime.port}`;
      const tools = createSharedScoutTools({ HOME: "/h", PATH: process.env.PATH, OPENSCOUT_BROKER_URL: runtimeUrl });
      const connect = async (name: string) => {
        const context = {
          env: { HOME: "/h", PATH: process.env.PATH, OPENSCOUT_BROKER_URL: runtimeUrl, OPENSCOUT_AGENT: `agent-${name}`, CLAUDE_CODE_SESSION_ID: `session-${name}` },
          currentDirectory: `/work/${name}`,
          scope: { lifetime: new AbortController().signal, flights: new Set<string>(), notify: async () => {} },
        };
        const server = tools.connect(context);
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(b);
        const client = new Client({ name, version: "0" });
        await client.connect(a);
        return client;
      };
      const [one, two] = await Promise.all([connect("one"), connect("two")]);
      // `show` reads the session on both sides of an await, then posts the caller.
      const show = (client: Client, caption: string) => client.callTool({ name: "show", arguments: { path: "/work/shot.png", caption } });
      await Promise.all([show(one, "one-a"), show(two, "two-a"), show(one, "one-b"), show(two, "two-b")]);
      expect(maxOpen).toBeGreaterThanOrEqual(2);
      const seen = bodies
        .map((b) => [b.caption, b.caller.actorId, b.caller.currentDirectory, b.caller.metadata.sessionId, b.caller.metadata.harness])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
      expect(seen).toEqual([
        ["one-a", "agent-one", "/work/one", "session-one", "claude"],
        ["one-b", "agent-one", "/work/one", "session-one", "claude"],
        ["two-a", "agent-two", "/work/two", "session-two", "claude"],
        ["two-b", "agent-two", "/work/two", "session-two", "claude"],
      ]);
      for (const client of [one, two]) {
        expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual([...SCOUT_MCP_LOCAL_DEFAULT_TOOLS].sort());
      }
      await Promise.all([one.close(), two.close()]);
    } finally {
      runtime.stop(true);
    }
  });
});

test("diagnostics require a fresh proof for this listener, method and target", async () => {
  const directory = mkdtempSync(join(tmpdir(), "scout-shared-proof-"));
  const start = (port = 0) => startSharedScoutMcpServer({ port, env: { ...process.env, OPENSCOUT_STATE_DIR: directory } });
  let handle = await start();
  const port = handle.port;
  const read = (path: string, headers?: Record<string, string>, method = "GET") => fetch(new URL(path, handle.url), { headers, method });
  try {
    for (const path of ["/stats", "/sessions"]) expect((await read(path)).status).toBe(403);
    const proof = sharedMcpDiagnosticsHeaders(directory, port, "/sessions");
    expect((await read("/stats", proof)).status).toBe(403);
    expect((await read("/sessions", proof, "POST")).status).toBe(403);
    expect((await read("/sessions", proof)).status).toBe(200);
    expect((await read("/sessions", proof)).status).toBe(403);
    const beforeRestart = sharedMcpDiagnosticsHeaders(directory, port, "/stats");
    await handle.stop();
    handle = await start(port);
    expect((await read("/stats", beforeRestart)).status).toBe(403);
    expect(await probeSharedMcpServer(port, 1_000, directory)).toMatchObject({ reachable: true });
  } finally { await handle.stop(); rmSync(directory, { recursive: true, force: true }); }
});

describe.if(process.platform === "darwin")("shared server", () => {
  let directory: string;
  let handle: SharedMcpServerHandle | undefined;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "scout-shared-instance-")); });
  const start = (options: Parameters<typeof startSharedScoutMcpServer>[0] = {}) => startSharedScoutMcpServer({
    ...options, env: { ...(options.env ?? process.env), OPENSCOUT_STATE_DIR: directory },
  });
  afterEach(async () => { await handle?.stop(); handle = undefined; rmSync(directory, { recursive: true, force: true }); });

  test("a cold Ask with an inline reply survives replacement of the installed bundle", async () => {
    const dist = join(directory, "dist");
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "shared-http.ts")], outdir: dist,
      target: "bun", format: "esm", splitting: true, minify: true, external: ["varlock"],
    });
    expect(build.success).toBe(true);
    // An update can replace the manifest before the running bundle loads its server code.
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "@openscout/scout", version: "0.0.0-replacement" }));
    const flight = { id: "flt-update", invocationId: "inv-update", requesterId: "test", state: "completed", output: "Still here", targetAgentId: "session-probe" };
    const receipts = new BrokerRequestReceipts(join(directory, "receipts"));
    let attempts = 0;
    let effects = 0;
    const { home } = codexHomeWithRollout(directory);
    // The critical path cannot depend on when the background timer fires.
    const env = { HOME: directory, CODEX_HOME: home, OPENSCOUT_STATE_DIR: directory, OPENSCOUT_BROKER_URL: "http://127.0.0.1:1", OPENSCOUT_MCP_PRELOAD: "0" };
    const originalFetch = globalThis.fetch;
    const previousUrl = process.env.OPENSCOUT_BROKER_URL;
    try {
      // Only the SDK may open a socket. Deliberately give the process a
      // different runtime so falling back to that address fails this test.
      process.env.OPENSCOUT_BROKER_URL = "http://127.0.0.1:2";
      globalThis.fetch = (async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.href === handle?.url) return originalFetch(input, init);
        if (url.origin !== env.OPENSCOUT_BROKER_URL || (init && "unix" in init && init.unix)) throw new Error("Unexpected runtime");
        const path = url.pathname;
        if (path === "/v1/node") return Response.json({ id: "node-update", capabilities: ["ask-reply/1"] });
        if (path === "/v1/spine/head") return Response.json({ seq: 1, nodeId: "node-update", storeEpoch: "test:1" });
        if (path === "/v1/invocations/inv-update/lifecycle") return Response.json({ ...flight, flightId: flight.id });
        if (path === "/v1/spine/flight") return Response.json({ items: [flight], hasMore: false });
        if (path === "/v1/deliver") {
          const body = await (input instanceof Request ? input : new Request(input, init)).json() as {
            caller: { actorId: string }; requestId: string;
          };
          const result = await receipts.run(body.caller.actorId, body.requestId, "deliver", body, async () => {
            effects++;
            return { kind: "delivery", accepted: true, conversation: { id: "test" },
              message: { id: "msg-update" }, flight, receipt: { flightId: flight.id } };
          });
          // Lose the response only after recording acceptance.
          if (++attempts === 1) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
          return Response.json(result);
        }
        if (path === "/v1/spine/flight/" + flight.id || path === "/v1/flight/" + flight.id) return Response.json({ record: flight });
        if (path === "/v1/flights/" + flight.id) return Response.json({ flight });
        return Response.json({ ok: true });
      }) as typeof fetch;
      const shared: typeof import("./shared-http.ts") = await import(join(dist, "shared-http.js"));
      handle = await shared.startSharedScoutMcpServer({ port: 0, env, resolveIdentity: stubIdentity({ env }), log: () => {} });
      const { client } = await connectClient(handle.url);
      try {
        // The handshake must identify the loaded bundle, even beside a newer manifest.
        const manifest = await Bun.file(join(import.meta.dir, "../../../package.json")).json();
        expect(client.getServerVersion()?.version).toBe(manifest.version);
        await client.listTools();
        renameSync(dist, join(directory, "previous"));
        writeFileSync(join(directory, "context.txt"), "Include the last edit.");
        const result = await client.callTool({ name: "ask", _meta: codexMeta(THREAD, "turn-2"),
          arguments: { projectPath: directory, runtime: "codex", body: "Check the update", attachFiles: ["context.txt"], replyMode: "inline", timeoutSeconds: 2 },
        });
        expect(result.structuredContent ?? result.content).toMatchObject({
          ok: true, reply: flight.output, ids: { flightId: flight.id },
          contextSplice: { items: [{ label: "context.txt" }] },
        });
        const lookup = await client.callTool({ name: "flight_get", _meta: codexMeta(THREAD, "turn-2"), arguments: { flightId: flight.id } });
        expect(lookup.structuredContent ?? lookup.content).toMatchObject({ found: true, flight: { id: flight.id } });
        expect({ attempts, effects }).toEqual({ attempts: 2, effects: 1 });
      } finally { await client.close(); }
    } finally {
      globalThis.fetch = originalFetch;
      if (previousUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = previousUrl;
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  test("serves the selected profile to every connection, regardless of peer environment", async () => {
    handle = await start({ profile: resolveLocalMcpProfile("git"), log: () => {},
      resolveIdentity: stubIdentity({ env: { OPENSCOUT_MCP_PROFILE: "full" } }),
    });
    const clients = await Promise.all([0, 1, 2].map(async () => {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(required(handle, "handle").url)));
      return client;
    }));
    const lists = await Promise.all(clients.map((c) => c.listTools()));
    for (const { tools } of lists) {
      expect(tools.map(t => t.name).sort()).toEqual([...SCOUT_MCP_LOCAL_DEFAULT_TOOLS, "diff_read", "worktree_changes"].sort());
    }
    expect(handle.stats().profile).toBe("git");
    expect(await probeSharedMcpServer(handle.port, 1_000, directory)).toMatchObject({ reachable: true, profile: "git" });
    expect(handle.connections()).toHaveLength(3);
    expect(new Set(handle.connections().map((c) => c.id)).size).toBe(3);
    expect(handle.connections().every((c) => c.identity.pid === process.pid)).toBe(true);
    await Promise.all(clients.map((c) => c.close()));
  });

  test("a tool call's stream opens while the tool is still running", async () => {
    // The runtime holds every request, so the tool cannot return until released.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const runtime = Bun.serve({
      port: 0, hostname: "127.0.0.1", idleTimeout: 0,
      fetch: async () => { await held; return Response.json({ ok: true }); },
    });
    try {
      handle = await start({
        env: { HOME: "/h", PATH: process.env.PATH, OPENSCOUT_BROKER_URL: `http://127.0.0.1:${runtime.port}` },
        log: () => {},
        resolveIdentity: stubIdentity({ harness: "claude", processName: "claude", env: { HOME: "/h", PATH: process.env.PATH ?? "" } }),
      });
      const initialized = await rpc(handle.url, {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      });
      const session = { "mcp-session-id": required(initialized.headers.get("mcp-session-id"), "initialized"), "mcp-protocol-version": "2025-06-18" };
      expect(await initialized.text()).toStartWith(": open\n\n");
      await rpc(handle.url, { jsonrpc: "2.0", method: "notifications/initialized" }, session);

      // fetch resolves when the headers arrive. A client that limits that wait
      // (Claude Code: 60 seconds) fails the call if they come with the result.
      const call = rpc(handle.url, {
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "show", arguments: { path: "/work/shot.png", caption: "a" } },
      }, session);
      const response = await Promise.race([call, Bun.sleep(3_000).then(() => null)]);
      expect(response).not.toBeNull();
      expect(required(response, "response").headers.get("content-type")).toStartWith("text/event-stream");
      const reader = required(response?.body, "body").getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toBe(": open\n\n");

      release();
      let rest = "";
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += decoder.decode(chunk.value);
      const message = JSON.parse(required(rest.split("\n").find((line) => line.startsWith("data: ")), "rest").slice("data: ".length));
      expect(message).toMatchObject({ jsonrpc: "2.0", id: 2 });
    } finally {
      release();
      runtime.stop(true);
    }
  });

  test("an unknown session id gets 404 so the client starts over", async () => {
    handle = await start({ log: () => {} });
    const response = await fetch(handle.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "missing" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(404);
  });

  test("a Codex connection runs each call as the thread it names, in that thread's latest folder", async () => {
    const runtime = recordingRuntime();
    const { home } = codexHomeWithRollout("/work/latest-turn");
    try {
      handle = await start({
        env: { HOME: "/h", PATH: process.env.PATH, OPENSCOUT_BROKER_URL: runtime.url },
        log: () => {},
        resolveIdentity: stubIdentity({ env: { HOME: "/h", PATH: process.env.PATH ?? "", CODEX_HOME: home } }),
      });
      const { client } = await connectClient(handle.url);
      // Codex lists tools before any thread is known; that is process-scoped.
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      expect(handle.connections()[0].thread).toBeNull();

      await client.callTool({ name: "show", arguments: { path: "/work/shot.png", caption: "a" }, _meta: codexMeta(THREAD, "turn-2") });
      const caller = runtime.bodies[runtime.bodies.length - 1].caller;
      expect([caller.metadata.sessionId, caller.metadata.harness, caller.currentDirectory]).toEqual([THREAD, "codex", "/work/latest-turn"]);

      const [listed] = await (await fetch(handle.url.replace("/mcp", "/sessions"), { headers: sharedMcpDiagnosticsHeaders(directory, handle.port, "/sessions") })).json() as Record<string, unknown>[];
      expect(listed).toMatchObject({ harness: "codex", sessionId: THREAD, cwd: "/work/latest-turn" });
      // The MCP session id authorizes requests; /sessions never shows it.
      expect(JSON.stringify(listed)).not.toContain(handle.connections()[0].id);

      // A call that names another thread is refused, and nothing reaches the runtime.
      const posts = runtime.bodies.length;
      await expect(client.callTool({ name: "show", arguments: { path: "/work/shot.png", caption: "b" }, _meta: codexMeta(OTHER_THREAD, "turn-9") }))
        .rejects.toThrow(/belongs to Codex thread/);
      expect(runtime.bodies.length).toBe(posts);
      await client.close();
    } finally {
      runtime.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("two first calls naming different threads at once: one binds, the other is refused", async () => {
    const runtime = recordingRuntime();
    const { home, rollout } = codexHomeWithRollout("/work/thread-a");
    writeRollout(home, OTHER_THREAD, [JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-b", cwd: "/work/thread-b" } }), ""]);
    try {
      handle = await start({
        env: { HOME: "/h", PATH: process.env.PATH, OPENSCOUT_BROKER_URL: runtime.url },
        log: () => {},
        resolveIdentity: stubIdentity({ env: { HOME: "/h", PATH: process.env.PATH ?? "", CODEX_HOME: home } }),
      });
      const { client } = await connectClient(handle.url);
      // The first call names a turn the rollout doesn't hold yet, so its
      // lookup is still waiting when the second call arrives.
      const first = Promise.allSettled([client.callTool({ name: "show", arguments: { path: "/work/a.png", caption: "a" }, _meta: codexMeta(THREAD, "turn-3") })]);
      expect(await waitUntil(() => required(handle, "handle").connections()[0]?.thread?.id === THREAD, 5_000)).toBe(true);
      const second = Promise.allSettled([client.callTool({ name: "show", arguments: { path: "/work/b.png", caption: "b" }, _meta: codexMeta(OTHER_THREAD, "turn-b") })]);
      const secondResults = await second;
      appendFileSync(rollout, `${JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-3", cwd: "/work/thread-a-3" } })}\n`);
      const results = [...await first, ...secondResults];
      expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
      expect(String((results[1] as PromiseRejectedResult).reason)).toMatch(/belongs to Codex thread/);
      expect(runtime.bodies.map((body) => [body.caller.metadata.sessionId, body.caller.currentDirectory])).toEqual([[THREAD, "/work/thread-a-3"]]);
      expect(required(handle.connections()[0].thread, "handle").id).toBe(THREAD);
      await client.close();
    } finally {
      runtime.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  test("refuses a Codex call that names no thread, or whose folder can't be found", async () => {
    const runtime = recordingRuntime();
    const home = mkdtempSync(join(tmpdir(), "scout-codex-home-"));
    try {
      handle = await start({
        env: { HOME: "/h", PATH: process.env.PATH, OPENSCOUT_BROKER_URL: runtime.url },
        log: () => {},
        resolveIdentity: stubIdentity({ env: { HOME: "/h", PATH: process.env.PATH ?? "", CODEX_HOME: home } }),
      });
      const { client } = await connectClient(handle.url);
      await expect(client.callTool({ name: "show", arguments: { path: "/work/a.png", caption: "a" } }))
        .rejects.toThrow(/without _meta.threadId/);
      await expect(client.callTool({ name: "show", arguments: { path: "/work/a.png", caption: "a" }, _meta: codexMeta(THREAD, "turn-1") }))
        .rejects.toThrow(/found no rollout/);
      expect(runtime.bodies.length).toBe(0);
      await client.close();
    } finally {
      runtime.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a session id works only from the process that opened it", async () => {
    handle = await start({ log: () => {} });
    const { client } = await connectClient(handle.url);
    const sessionId = handle.connections()[0].id;
    const script = `const r = await fetch(${JSON.stringify(handle.url)}, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": ${JSON.stringify(sessionId)} }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" }) }); process.stdout.write(String(r.status));`;
    const other = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(other.stdout).text(),
      new Response(other.stderr).text(),
      other.exited,
    ]);
    expect({ exitCode, stderr, status: stdout.trim() }).toEqual({ exitCode: 0, stderr: "", status: "403" });
    // The owner still works.
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  }, 15_000);

  test("refuses foreign hosts and browser origins", async () => {
    handle = await start({ log: () => {} });
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
    expect((await rpc(handle.url, init, { origin: "https://example.com" })).status).toBe(403);
    expect((await rpc(handle.url, init, { host: "attacker.example" })).status).toBe(403);
    expect((await fetch(handle.url.replace("/mcp", "/sessions"), { headers: { origin: "https://example.com" } })).status).toBe(403);
    expect((await rpc(handle.url, init, { origin: `http://127.0.0.1:${handle.port}` })).status).toBe(200);
  });

  test("answers a probe without a session before resolving the peer", async () => {
    let resolved = 0;
    const resolveIdentity = stubIdentity();
    handle = await start({ log: () => {}, resolveIdentity: (pid) => { resolved += 1; return resolveIdentity(pid); } });
    // Claude sends server/discover before initialize.
    const response = await rpc(handle.url, { jsonrpc: "2.0", id: 0, method: "server/discover", params: {} });
    expect(response.status).toBe(400);
    expect(resolved).toBe(0);
    expect(handle.connections()).toHaveLength(0);
  });

  test("refuses a session that names another runtime", async () => {
    handle = await start({
      env: { HOME: "/h", PATH: process.env.PATH, OPENSCOUT_BROKER_URL: "http://127.0.0.1:43110" },
      log: () => {},
      resolveIdentity: stubIdentity({ env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:24400" } }),
    });
    const response = await rpc(handle.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("http://127.0.0.1:24400");
    expect(handle.connections()).toHaveLength(0);
  });

  test("drops an idle Codex connection; Codex gets 404 and starts over", async () => {
    handle = await start({ log: () => {}, idleTimeoutMs: 150, reapIntervalMs: 50, resolveIdentity: stubIdentity() });
    const { client } = await connectClient(handle.url);
    const sessionId = handle.connections()[0].id;
    expect(await waitUntil(() => required(handle, "handle").connections().length === 0, 3_000)).toBe(true);
    expect((await rpc(handle.url, { jsonrpc: "2.0", id: 9, method: "tools/list" }, { "mcp-session-id": sessionId })).status).toBe(404);
    // Still a client: it reconnects on its next call, so a draining server stays up for it.
    const stats = await (await fetch(handle.url.replace(/\/mcp$/, "/stats"), { headers: sharedMcpDiagnosticsHeaders(directory, handle.port, "/stats") })).json() as { clientPids: number[] };
    expect(stats.clientPids).toEqual([process.pid]);
    await client.close().catch(() => {});
  }, 15_000);

  test("registers each process it serves on disk before answering, for a drain", async () => {
    const clientsDir = join(directory, "clients");
    handle = await start({
      log: () => {}, resolveIdentity: stubIdentity(),
      env: { ...process.env, OPENSCOUT_MCP_SHARED_CLIENTS_DIR: clientsDir },
    });
    const { client } = await connectClient(handle.url);
    expect(readdirSync(clientsDir)).toEqual([String(process.pid)]);
    await client.close().catch(() => {});
  });

  test("keeps an idle Claude connection: its process exiting ends it", async () => {
    handle = await start({ log: () => {}, idleTimeoutMs: 150, reapIntervalMs: 50, resolveIdentity: stubIdentity({ harness: "claude", processName: "claude" }) });
    const { client } = await connectClient(handle.url);
    await Bun.sleep(400);
    expect(handle.connections()).toHaveLength(1);
    await client.close();
  });
});

describe("Codex threads", () => {
  test("reads the thread and turn from the metadata Codex sends", () => {
    expect(codexThreadIdFromMeta(codexMeta(THREAD, "turn-1"))).toBe(THREAD);
    expect(codexThreadIdFromMeta({ "x-codex-turn-metadata": { thread_id: THREAD.toUpperCase() } })).toBe(THREAD);
    expect(codexTurnIdFromMeta(codexMeta(THREAD, "turn-1"))).toBe("turn-1");
    // Claude's metadata names a tool use, not a session.
    expect(codexThreadIdFromMeta({ "claudecode/toolUseId": "toolu_1", progressToken: 2 })).toBeNull();
    expect(codexThreadIdFromMeta({ threadId: "../../etc" })).toBeNull();
    expect(codexThreadIdFromMeta(undefined)).toBeNull();
  });

  test("finds a thread's rollout by the date in its id and reads its latest folder", async () => {
    const { home, rollout } = codexHomeWithRollout("/work/latest-turn");
    try {
      expect(await findCodexRollout(THREAD, home)).toBe(rollout);
      expect(await findCodexRollout(OTHER_THREAD, home)).toBeNull();
      expect(await readCodexRolloutCwd(rollout)).toBe("/work/latest-turn");
      writeFileSync(rollout, `${JSON.stringify({ type: "session_meta", payload: { cwd: "/work/start" } })}\n`);
      expect(await readCodexRolloutCwd(rollout)).toBe("/work/start");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("reads the named turn's folder past megabytes of output", async () => {
    const home = mkdtempSync(join(tmpdir(), "scout-codex-home-"));
    // Multibyte text, so chunk edges fall inside characters; one line longer
    // than a chunk; and a quoted turn_context inside output, which isn't one.
    const output = (index: number) => JSON.stringify({ type: "response_item", payload: { text: `${"é—".repeat(400)} ${index} {"type":"turn_context","payload":{"cwd":"/fake"}}` } });
    const rollout = writeRollout(home, THREAD, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/work/start" } }),
      JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-1", cwd: "/work/first" } }),
      ...Array.from({ length: 300 }, (_, index) => output(index)),
      JSON.stringify({ type: "turn_context", payload: { turn_id: "turn-2", cwd: "/work/moved" } }),
      JSON.stringify({ type: "response_item", payload: { text: "x".repeat(300 * 1024) } }),
      ...Array.from({ length: 300 }, (_, index) => output(index)),
      "",
    ]);
    try {
      expect(Bun.file(rollout).size).toBeGreaterThan(1024 * 1024);
      expect(await readCodexRolloutCwd(rollout, "turn-2")).toBe("/work/moved");
      expect(await readCodexRolloutCwd(rollout)).toBe("/work/moved");
      expect(await readCodexRolloutCwd(rollout, "turn-1")).toBe("/work/first");
      expect(await readCodexRolloutCwd(rollout, "turn-3")).toBeNull();
      // A Codex whose turn_context names no turn: its latest turn is the one.
      writeRollout(home, THREAD, [
        JSON.stringify({ type: "turn_context", payload: { cwd: "/work/old" } }),
        JSON.stringify({ type: "turn_context", payload: { cwd: "/work/new" } }),
        "",
      ]);
      expect(await readCodexRolloutCwd(rollout, "turn-9")).toBe("/work/new");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("event stream opening", () => {
  const encoder = new TextEncoder();
  const eventStream = { "content-type": "text/event-stream", "mcp-session-id": "s1" };

  test("puts a comment before the stream's own events and keeps status and headers", async () => {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("event: message\ndata: {\"id\":1}\n\n"));
        controller.enqueue(encoder.encode("event: message\ndata: {\"id\":2}\n\n"));
        controller.close();
      },
    });
    const opened = openEventStream(new Response(source, { status: 200, headers: eventStream }));
    expect(opened.status).toBe(200);
    expect(opened.headers.get("mcp-session-id")).toBe("s1");
    expect(await opened.text()).toBe(": open\n\nevent: message\ndata: {\"id\":1}\n\nevent: message\ndata: {\"id\":2}\n\n");
  });

  test("leaves every other response as it is", () => {
    const json = Response.json({ jsonrpc: "2.0", id: 1, result: {} });
    const accepted = new Response(null, { status: 202 });
    const emptyStream = new Response(null, { status: 200, headers: eventStream });
    expect(openEventStream(json)).toBe(json);
    expect(openEventStream(accepted)).toBe(accepted);
    expect(openEventStream(emptyStream)).toBe(emptyStream);
  });

  test("a client that leaves cancels the transport's stream", async () => {
    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>({ cancel(reason) { cancelled = reason; } });
    const reader = required(openEventStream(new Response(source, { headers: eventStream })).body, "openEventStream").getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": open\n\n");
    await reader.cancel("client left");
    expect(cancelled).toBe("client left");
  });
});

describe("runtime mismatch", () => {
  const server = { OPENSCOUT_BROKER_URL: "http://127.0.0.1:43110" };
  test("the same runtime spelled differently is not a mismatch", () => {
    expect(runtimeMismatch(server, { OPENSCOUT_BROKER_URL: "http://localhost:43110/" }, "http://127.0.0.1:43110")).toBeNull();
    expect(runtimeMismatch(server, {}, "http://127.0.0.1:43110")).toBeNull();
    // Agents the runtime starts get its LAN address, as seen on live Codex app-servers.
    const local = new Set(["localhost", "127.0.0.1", "::1", "192.0.2.25", "host-a"]);
    expect(runtimeMismatch(server, { OPENSCOUT_BROKER_URL: "https://192.0.2.25:43110" }, "http://127.0.0.1:43110", local)).toBeNull();
    expect(runtimeMismatch(server, { OPENSCOUT_BROKER_URL: "http://host-a:43110" }, "http://127.0.0.1:43110", local)).toBeNull();
    // This machine's real addresses count without being listed.
    expect(runtimeMismatch(server, { OPENSCOUT_BROKER_URL: "http://[::1]:43110" }, "http://127.0.0.1:43110")).toBeNull();
  });
  test("another runtime or another instance is", () => {
    const local = new Set(["localhost", "127.0.0.1", "::1", "192.0.2.25"]);
    expect(runtimeMismatch(server, { OPENSCOUT_BROKER_URL: "https://192.0.2.40:43110" }, "http://127.0.0.1:43110", local)).toContain("192.0.2.40");
    expect(runtimeMismatch(server, { OPENSCOUT_BROKER_URL: "http://127.0.0.1:24400" }, "http://127.0.0.1:43110")).toContain("24400");
    expect(runtimeMismatch({}, { OPENSCOUT_INSTANCE: "dev" }, "http://127.0.0.1:43110")).toContain("instance dev");
    expect(runtimeMismatch({}, { OPENSCOUT_INSTANCE: "default" }, "http://127.0.0.1:43110")).toBeNull();
  });
});

describe("MCP SDK internals", () => {
  test("the SDK is the version the shared tools were checked against", async () => {
    // shared-tools.ts copies Protocol._requestHandlers and reads _capabilities,
    // _serverInfo and _instructions. After an SDK upgrade, check those fields
    // still exist and mean the same, run this file, then update the version.
    const entry = Bun.resolveSync("@modelcontextprotocol/sdk/server/index.js", import.meta.dir);
    let directory = dirname(entry);
    while (!(await Bun.file(join(directory, "package.json")).exists()) || (await Bun.file(join(directory, "package.json")).json()).name !== "@modelcontextprotocol/sdk") {
      directory = dirname(directory);
    }
    expect((await Bun.file(join(directory, "package.json")).json()).version).toBe("1.29.0");
    const tools = createSharedScoutTools({ HOME: "/h", PATH: process.env.PATH, OPENSCOUT_MCP_PROFILE: "routing" });
    expect(tools.methods.sort()).toEqual(["prompts/get", "prompts/list", "resources/list", "resources/read", "resources/templates/list", "tools/call", "tools/list"]);
  });
});

test("lag sampling sleeps between connections and resumes without charging idle time", async () => {
  const lag = createLagSampler(5);
  await Bun.sleep(20);
  expect(lag.summary().samples).toBe(0);
  lag.start();
  await Bun.sleep(25);
  lag.stop();
  const count = lag.summary().samples;
  expect(count).toBeGreaterThan(0);
  await Bun.sleep(20);
  expect(lag.summary().samples).toBe(count);
  lag.start();
  await Bun.sleep(25);
  lag.stop();
  expect(lag.summary().samples).toBeGreaterThan(count);
});
