import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The runtime-free Scout Radar plugin for Claude (plugins/radar). Its server is
// plain JavaScript with no dependencies, so it is loaded by URL here.
const REPO = resolve(import.meta.dir, "../../../..");
const SERVER = resolve(REPO, "plugins/radar/server/radar.mjs");
const radar = await import(pathToFileURL(SERVER).href);
const { buildRadarPlugin } = await import(pathToFileURL(resolve(REPO, "scripts/build-radar-plugin.ts")).href);

let home: string;
let claude: string;
let codex: string;
const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function rolloutDir(now = Date.now(), root = codex): string {
  const day = new Date(now);
  return join(root, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "scout-radar-plugin-"));
  buildRadarPlugin(join(home, "plugin"));
  claude = join(home, "claude");
  codex = join(home, "codex");
  process.env.CLAUDE_CONFIG_DIR = claude;
  process.env.CODEX_HOME = codex;
  const now = Date.now();

  // A repo and a linked worktree, so branches come from .git/HEAD and from a .git file.
  const repo = join(home, "dev", "payments");
  write(join(repo, ".git", "HEAD"), "ref: refs/heads/fix/retry\n");
  const worktree = join(home, "dev", "payments-docs");
  write(join(repo, ".git", "worktrees", "docs", "HEAD"), "ref: refs/heads/docs/radar\n");
  write(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "docs")}\n`);

  // Claude Code status files: this test process stands in for a live session.
  const live = process.pid;
  write(join(claude, "sessions", `${live}.json`), JSON.stringify({ pid: live, sessionId: "s-wait", cwd: repo, status: "waiting", name: "Fix retry backoff", statusUpdatedAt: now - 60_000 }));
  write(join(claude, "sessions", `${live}.4f2a.key`), "never-read-this-secret");
  write(join(claude, "sessions", "1.json"), JSON.stringify({ pid: 1, sessionId: "s-pid-one", cwd: repo, status: "busy", statusUpdatedAt: now }));
  write(join(claude, "sessions", "2147483646.json"), JSON.stringify({ pid: 2147483646, sessionId: "s-gone", cwd: repo, status: "busy", statusUpdatedAt: now }));
  write(join(claude, "sessions", `${live + 1}.json`), "{not json");

  // A subagent of the waiting session, by file name and time only.
  const project = join(claude, "projects", repo.replace(/[^A-Za-z0-9]/gu, "-"));
  write(join(project, "s-wait", "subagents", "agent-a1.jsonl"), "{}\n");
  write(join(project, "s-old.jsonl"), "{}\n");

  // Codex: one session with a branch and a parent, one Guardian review, one too old.
  write(join(codex, "session_index.jsonl"), [
    JSON.stringify({ id: "c-1", thread_name: "Write radar docs", updated_at: new Date(now - 5 * 60_000).toISOString() }),
    JSON.stringify({ id: "c-guard", thread_name: "Guardian review", updated_at: new Date(now).toISOString() }),
    JSON.stringify({ id: "c-old", thread_name: "Old thread", updated_at: new Date(now - 9 * 24 * 3600_000).toISOString() }),
    "{torn line",
  ].join("\n") + "\n");
  write(join(rolloutDir(now), "rollout-a-c-1.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "c-1", cwd: worktree, git: { branch: "docs/radar" }, originator: "codex_cli", parent_thread_id: "c-parent", instructions: "x".repeat(1000) } }) + "\n{\"type\":\"response_item\",\"payload\":{\"text\":\"transcript text\"}}\n");
  write(join(rolloutDir(now), "rollout-b-c-guard.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "c-guard", cwd: repo, source: { subagent: { other: "guardian" } } } }) + "\n");
  utimesSync(join(rolloutDir(now), "rollout-a-c-1.jsonl"), new Date(now - 5 * 60_000), new Date(now - 5 * 60_000));
});

afterAll(() => {
  if (saved.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved.claude;
  if (saved.codex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = saved.codex;
  rmSync(home, { recursive: true, force: true });
});

describe("Scout Radar plugin sweep", () => {
  test("finds live Claude Code sessions, their subagents and recent Codex sessions, with branches", () => {
    const { radar: result } = radar.sweep({});
    expect(result.schema).toBe("scout.session-radar/v1");
    const byId = Object.fromEntries(result.sessions.map((s: RadarSession) => [s.identity.nativeSessionId, s]));

    expect(byId["s-wait"].activity.state).toBe("waiting_for_approval");
    expect(byId["s-wait"].branch).toBe("fix/retry");
    expect(byId["s-wait"].repoName).toBe("payments");
    expect(byId["agent-a1"].parentSessionId).toBe("s-wait");

    expect(byId["c-1"].identity.harness).toBe("codex");
    expect(byId["c-1"].branch).toBe("docs/radar");
    expect(byId["c-1"].parentSessionId).toBe("c-parent");
    expect(byId["c-1"].title).toBe("Write radar docs");

    // Dead processes, Guardian reviews and threads outside the window are left out.
    expect(byId["s-gone"]).toBeUndefined();
    expect(byId["s-pid-one"]).toBeUndefined();
    expect(byId["c-guard"]).toBeUndefined();
    expect(byId["c-old"]).toBeUndefined();
    expect(result.sessions[0].identity.nativeSessionId).toBe("s-wait");
  });

  test("reads a worktree's branch through its .git file", () => {
    const { radar: result } = radar.sweep({ project: "payments-docs" });
    expect(result.sessions.map((s: RadarSession) => s.branch)).toEqual(["docs/radar"]);
  });

  test("says what it read and never repeats file contents it should not open", () => {
    const text = radar.sweepText(radar.sweep({}));
    expect(text).toContain("without the Scout runtime");
    expect(text).toContain("Needs you (1)");
    expect(text).toContain("Fix retry backoff");
    expect(text).toContain("payments@fix/retry");
    expect(text).toContain("64 KiB");
    const full = JSON.stringify(radar.sweep({}));
    expect(full).not.toContain("transcript text");
    expect(full).not.toContain("never-read-this-secret");
    expect(full).not.toContain("x".repeat(1000));
    expect(text).not.toContain("never-read-this-secret");
    expect(text).not.toContain("transcript text");
  });

  test("does not follow a symlinked index or leak unrelated project counts", () => {
    const other = join(home, "other");
    mkdirSync(other);
    symlinkSync(join(codex, "session_index.jsonl"), join(other, "session_index.jsonl"));
    process.env.CODEX_HOME = other;
    try {
      const result = radar.sweep({ project: "payments-docs" });
      expect(result.radar.sessions).toEqual([]);
      expect(result.recentClaude).toBe(0);
      expect(radar.sweep({}).radar.sessions.some((s: RadarSession) => s.identity.harness === "codex")).toBe(false);
    } finally {
      process.env.CODEX_HOME = codex;
    }
  });

  test("never parses a message, later record, or over-limit header as Codex metadata", () => {
    const other = join(home, "bounded");
    const ids = ["wrong-kind", "later", "oversized"];
    const index = ids.map(id => JSON.stringify({ id, updated_at: Date.now() })).join("\n");
    write(join(other, "session_index.jsonl"), index);
    process.env.CODEX_HOME = other;
    const dir = rolloutDir(Date.now(), other);
    try {
      const payload = { cwd: "/not-metadata", instructions: "not-for-the-result" };
      const header = (id: string) => JSON.stringify({ type: "session_meta", payload: { id, ...payload } });
      write(join(dir, "rollout-a.jsonl"), JSON.stringify({ type: "response_item", payload: { id: ids[0], ...payload } }));
      write(join(dir, "rollout-b.jsonl"), "{}\n" + header("later"));
      write(join(dir, "rollout-c.jsonl"), " ".repeat(65536) + header("oversized"));
      const result = radar.sweep({});
      const rows = result.radar.sessions.filter((s: RadarSession) => s.identity.harness === "codex");
      expect(rows).toHaveLength(3);
      expect(rows.every((s: RadarSession) => s.cwd === null)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("not-for-the-result");
    } finally {
      process.env.CODEX_HOME = codex;
    }
  });

  test("activeOnly keeps only sessions that work or need the operator", () => {
    const { radar: result } = radar.sweep({ activeOnly: true });
    expect(result.sessions.map((s: RadarSession) => s.identity.nativeSessionId)).toEqual(["s-wait"]);
  });

  test("only ever reads a runtime on the loopback address", () => {
    expect(radar.runtimeBase({})).toBe("http://127.0.0.1:43110");
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "http://127.0.0.1:24400" })).toBe("http://127.0.0.1:24400");
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "http://localhost:24400/x" })).toBe("http://127.0.0.1:24400");
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "http://example.com:43110" })).toBeNull();
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "https://127.0.0.1:43110" })).toBeNull();
  });
});

/** Runs the plugin server over stdio and sends it JSON-RPC requests, one per line. */
type RadarSession = { identity: { nativeSessionId: string; harness: string }; branch: string; cwd: string | null };
type RadarReply = {
  id: number; error: { code: number; message: string };
  result: {
    isError?: boolean; serverInfo: { name: string };
    tools: { name: string; _meta: { ui: { resourceUri: string; visibility: string[] } }; annotations: { readOnlyHint: boolean } }[];
    _meta: Record<string, unknown> & { "openscout/sweep": { open: number } };
    content: { text: string }[]; contents: { mimeType: string; text: string }[];
    structuredContent: { nodeId: string; identity: { nodeId: string }; sessions: RadarSession[] };
  };
};

async function talk(env: Record<string, string>, requests: object[]): Promise<RadarReply[]> {
  const proc = Bun.spawn(["node", join(home, "plugin/server/radar.mjs")], {
    cwd: home,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, ...env },
  });
  for (const request of requests) proc.stdin.write(`${JSON.stringify(request)}\n`);
  proc.stdin.end();
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(exit).toBe(0);
  expect(stderr).toBe("");
  const replies = stdout.trim().split("\n").map(line => JSON.parse(line));
  expect(replies).toHaveLength(requests.filter(r => "id" in r && r.id !== undefined).length);
  return replies.sort((a, b) => a.id - b.id);
}

const call = (id: number, name: string, args: unknown = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

describe("Scout Radar plugin server", () => {
  test("serves the tools and the card, and sweeps when no runtime answers", async () => {
    const [init, list, swept, peek, page, other] = await talk({ OPENSCOUT_BROKER_URL: "http://127.0.0.1:9" }, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      call(3, "session_radar"),
      call(4, "session_peek", { ref: "local/claude/s-wait" }),
      { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "ui://scout/radar.html" } },
      call(6, "session_radar", { allHosts: true }),
    ]);
    expect(init.result.serverInfo.name).toBe("scout-radar");
    const tools = Object.fromEntries(list.result.tools.map(t => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(["scout_radar_snapshot", "scout_session_peek", "session_peek", "session_radar"]);
    expect(tools.session_radar._meta.ui.resourceUri).toBe("ui://scout/radar.html");
    expect(tools.scout_session_peek._meta.ui.visibility).toEqual(["app"]);
    expect(tools.session_radar.annotations.readOnlyHint).toBe(true);

    expect(swept.result.isError).toBeUndefined();
    expect(swept.result._meta["openscout/sweep"].open).toBe(0);
    expect(swept.result.structuredContent.sessions.some((s: RadarSession) => s.identity.nativeSessionId === "c-1")).toBe(true);

    expect(peek.result.isError).toBe(true);
    expect(peek.result._meta["openscout/runtime"]).toBe("unavailable");
    expect(peek.result.content[0].text).toContain("scout setup");

    expect(page.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect(page.result.contents[0].text).toContain("<title>Scout Radar</title>");

    expect(other.result.isError).toBe(true);
    expect(other.result.content[0].text).toContain("this machine only");
  });

  test("pins both tools to the selected socket and never substitutes TCP or a sweep", async () => {
    let probes = 0;
    const tcp = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch() { probes++; return new Response("wrong instance", { status: 503 }); },
    });
    const socket = join(home, "r.sock");
    const env = { OPENSCOUT_BROKER_URL: `http://127.0.0.1:${tcp.port}` };
    const selected = { ...env, OPENSCOUT_BROKER_SOCKET_PATH: socket };
    const strict = { ...env, OPENSCOUT_BROKER_SOCKET_ONLY: "1" };
    const requests = [call(1, "session_radar"), call(2, "session_peek", { ref: "s1" })];
    const denied = async (settings: Record<string, string>, reason: RegExp) => {
      const replies = await talk(settings, requests);
      expect(probes).toBe(0);
      for (const { result } of replies) {
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toMatch(reason);
        expect(result._meta["openscout/sweep"]).toBeUndefined();
        expect(result.structuredContent).toBeUndefined();
      }
    };
    try {
      await denied(strict, /socket/i);
      await denied(selected, /socket/i);
      await denied({ ...env, OPENSCOUT_BROKER_SOCKET_PATH: "r.sock" }, /socket/i);
      const seen: string[] = [];
      let status = 200;
      const broker = Bun.serve({
        unix: socket,
        fetch(request) {
          const { pathname, search } = new URL(request.url);
          seen.push(pathname + search);
          if (pathname === "/health") return Response.json({ ok: true, nodeId: "chosen" });
          if (status === 302) return Response.redirect(env.OPENSCOUT_BROKER_URL);
          if (status === 403) return new Response(null, { status });
          return Response.json(pathname.endsWith("/brief")
            ? { schema: "scout.session-brief/v1", identity: { nodeId: "chosen", harness: "claude", nativeSessionId: "s1" }, recentActions: [], activity: { state: "working" } }
            : { schema: "scout.session-radar/v1", nodeId: "chosen", sessions: [] });
        },
      });
      try {
        await denied({ ...selected, ...strict, SCOUT_RADAR_OFFLINE: "1" }, /offline/i);
        const alias = join(home, "alias.sock");
        symlinkSync(socket, alias);
        await denied({ ...env, OPENSCOUT_BROKER_SOCKET_PATH: alias }, /socket/i);
        expect(seen).toEqual([]);
        const [snapshot, peek] = await talk(selected, requests);
        expect(snapshot.result.structuredContent.nodeId).toBe("chosen");
        expect(peek.result.structuredContent.identity.nodeId).toBe("chosen");
        expect(seen.sort()).toEqual(["/health", "/health", "/v1/observed-sessions/brief?ref=s1", "/v1/observed-sessions/radar"]);
        status = 302;
        await denied(selected, /HTTP 302/);
        status = 403;
        await denied({ ...selected, ...strict }, /refused/i);
      } finally {
        broker.stop(true);
      }
    } finally {
      tcp.stop(true);
    }
  });

  test("reads the runtime when it answers, and reports a refusal", async () => {
    const body = {
      schema: "scout.session-radar/v1", nodeId: "air", scannedAt: Date.now(), availability: "available", totalMatched: 1, truncated: false,
      sessions: [{ identity: { nodeId: "air", harness: "claude", nativeSessionId: "r-1" }, links: [{ kind: "agent", id: "tlm" }], title: "Ship the radar", cwd: "/x/scout", repoName: "scout", branch: "main", activity: { state: "waiting_for_approval", lastActivityAt: Date.now(), ageSeconds: 1, activeTool: "Bash" }, headline: "Ship the radar", changedFileCount: 2, hasBlocker: true, blockers: ["Bash: bun run build"] }],
    };
    let status = 200;
    const brief = { schema: "scout.session-brief/v1", identity: body.sessions[0].identity,
      title: "Ship the radar", recentActions: [], activity: { state: "working" } };
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        seen.push(url.pathname + url.search);
        if (status === 302) return Response.redirect(url.origin + "/unexpected");
        if (url.pathname === "/health") return Response.json({ ok: true, nodeId: "air" });
        if (status !== 200) return Response.json({ error: "forbidden", hint: "private diagnostic" }, { status });
        return Response.json(url.pathname.endsWith("/brief") ? brief : body);
      },
    });
    try {
      const env = { OPENSCOUT_BROKER_URL: `http://127.0.0.1:${server.port}`, OPENSCOUT_WEB_PUBLIC_ORIGIN: "http://127.0.0.1:24410" };
      const [answered] = await talk(env, [call(1, "session_radar", { activeOnly: true })]);
      expect(answered.result.structuredContent.nodeId).toBe("air");
      expect(answered.result._meta["openscout/web"]).toBe("http://127.0.0.1:24410");
      expect(answered.result.content[0].text).toContain("waiting for: Bash: bun run build");
      expect(answered.result.content[0].text).toContain("ref: air/claude/r-1");
      expect(answered.result.content[0].text).toContain("tlm (Claude Code)");
      expect(seen).toContain("/v1/observed-sessions/radar?activeOnly=true");

      seen.length = 0;
      const rejected = await talk(env, [
        call(1, "session_peek", { on: "peer", ref: "s1" }),
        call(2, "scout_session_peek", { on: "peer", ref: "s1" }),
        call(3, "scout_radar_snapshot", { mode: "fleet" }),
        call(4, "scout_radar_snapshot", { mode: "local", on: "peer" }),
        call(5, "session_radar", { on: "peer" }),
        call(6, "session_radar", { limit: 101 }),
        call(7, "session_radar", { since: "bad" }),
      ]);
      expect(rejected.every(r => r.result.isError)).toBe(true);
      expect(seen).toEqual([]);
      const [offline] = await talk({ ...env, SCOUT_RADAR_OFFLINE: "1" }, [call(1, "session_radar")]);
      expect(offline.result._meta["openscout/sweep"]).toBeDefined();
      expect(seen).toEqual([]);
      const [foreign] = await talk(env, [call(1, "session_peek", { ref: "peer/claude/r-1" })]);
      expect(foreign.result.isError).toBe(true);
      expect(seen).toEqual(["/health"]);

      const [peek, refresh, plain, mismatch] = await talk(env, [
        call(1, "session_peek", { ref: "air/claude/r-1" }),
        call(2, "scout_session_peek", { ref: "air/claude/r-1" }),
        call(3, "session_peek", { ref: "tlm" }),
        call(4, "session_peek", { ref: "air/claude/r-2" }),
      ]);
      for (const r of [peek, refresh, plain]) expect<unknown>(r.result.structuredContent).toEqual(brief);
      expect(mismatch.result.isError).toBe(true);
      expect(seen.filter(path => path === "/v1/observed-sessions/brief?nodeId=air&harness=claude&nativeSessionId=r-1")).toHaveLength(2);
      expect(seen).toContain("/v1/observed-sessions/brief?ref=tlm");

      for (status of [403, 302, 503]) {
        const [refused] = await talk(env, [call(1, "session_radar")]);
        expect(refused.result.isError).toBe(true);
        expect(refused.result._meta["openscout/sweep"]).toBeUndefined();
        expect(JSON.stringify(refused)).not.toContain("private diagnostic");
      }
      expect(seen).not.toContain("/unexpected");
    } finally {
      server.stop(true);
    }
  });
});

describe("Scout Radar plugin build", () => {
  test("writes the plugin, the card page and the license into a new folder", () => {
    const out = join(home, "built");
    const plan = buildRadarPlugin(out, { dryRun: true });
    expect(existsSync(out)).toBe(false);
    const files: string[] = buildRadarPlugin(out);
    expect(files).toEqual(plan);
    expect(files.sort()).toEqual([".claude-plugin/plugin.json", ".mcp.json", "LICENSE", "README.md",
      "server/radar.html", "server/radar.mjs", "skills/radar/SKILL.md"]);
    expect(readFileSync(join(out, "server/radar.html")).equals(
      readFileSync(join(REPO, "packages/cli/src/mcp/apps/html/radar.html")))).toBe(true);
    for (const file of files) expect(existsSync(join(out, file))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(out, ".claude-plugin/plugin.json"), "utf8"));
    const mcp = JSON.parse(readFileSync(join(out, ".mcp.json"), "utf8"));
    expect(manifest.name).toBe("scout-radar");
    expect(mcp.mcpServers["scout-radar"].args).toEqual(["${CLAUDE_PLUGIN_ROOT}/server/radar.mjs"]);
    expect(readFileSync(join(out, "server/radar.html"), "utf8")).toContain("<title>Scout Radar</title>");
    expect(() => buildRadarPlugin(out)).toThrow(/already exists/u);
  });

  test("a missing packaged card fails explicitly instead of searching the host checkout", async () => {
    const page = join(home, "plugin/server/radar.html");
    const bytes = readFileSync(page);
    rmSync(page);
    try {
      const [missing] = await talk({ SCOUT_RADAR_OFFLINE: "1" }, [
        { jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: "ui://scout/radar.html" } },
      ]);
      expect(missing.error.code).toBe(-32603);
      expect(missing.error.message).toContain("build-radar-plugin.ts");
    } finally {
      writeFileSync(page, bytes);
    }
  });

  test("the README names every path the sweep reads", () => {
    const readme = readFileSync(resolve(REPO, "plugins/radar/README.md"), "utf8");
    for (const path of ["~/.claude/sessions/<pid>.json", ".git/HEAD", "~/.claude/projects/", "~/.codex/session_index.jsonl", "rollout-*.jsonl", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
      expect(readme).toContain(path);
    }
  });
});
