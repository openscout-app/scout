import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// The runtime-free Scout Radar plugin for Claude (plugins/radar). Its server is
// plain JavaScript with no dependencies, so it is loaded by URL here.
const REPO = resolve(import.meta.dir, "../../../..");
const SERVER = resolve(REPO, "plugins/radar/server/radar.mjs");
const radar: any = await import(pathToFileURL(SERVER).href);
const { buildRadarPlugin } = await import(pathToFileURL(resolve(REPO, "scripts/build-radar-plugin.ts")).href);

let home: string;
let claude: string;
let codex: string;
const saved = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function rolloutDir(now = Date.now()): string {
  const day = new Date(now);
  return join(codex, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "scout-radar-plugin-"));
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
    const byId = Object.fromEntries(result.sessions.map((s: any) => [s.identity.nativeSessionId, s]));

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
    expect(result.sessions.map((s: any) => s.branch)).toEqual(["docs/radar"]);
  });

  test("says what it read and never repeats file contents it should not open", () => {
    const text = radar.sweepText(radar.sweep({}));
    expect(text).toContain("without the Scout runtime");
    expect(text).toContain("Needs you (1)");
    expect(text).toContain("Fix retry backoff");
    expect(text).toContain("payments@fix/retry");
    expect(text).toContain("No transcript was opened.");
    expect(text).not.toContain("never-read-this-secret");
    expect(text).not.toContain("transcript text");
  });

  test("activeOnly keeps only sessions that work or need the operator", () => {
    const { radar: result } = radar.sweep({ activeOnly: true });
    expect(result.sessions.map((s: any) => s.identity.nativeSessionId)).toEqual(["s-wait"]);
  });

  test("only ever reads a runtime on the loopback address", () => {
    expect(radar.runtimeBase({})).toBe("http://127.0.0.1:43110");
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "http://127.0.0.1:24400" })).toBe("http://127.0.0.1:24400");
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "http://localhost:24400/x" })).toBe("http://localhost:24400");
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "http://example.com:43110" })).toBe("http://127.0.0.1:43110");
    expect(radar.runtimeBase({ OPENSCOUT_BROKER_URL: "https://127.0.0.1:43110" })).toBe("http://127.0.0.1:43110");
  });
});

/** Runs the plugin server over stdio and sends it JSON-RPC requests, one per line. */
async function talk(env: Record<string, string>, requests: unknown[]): Promise<any[]> {
  const proc = Bun.spawn(["node", SERVER], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, ...env },
  });
  for (const request of requests) proc.stdin.write(`${JSON.stringify(request)}\n`);
  proc.stdin.flush();
  const replies: any[] = [];
  const reader = proc.stdout.getReader();
  let buffer = "";
  const wanted = requests.filter((r: any) => r.id !== undefined).length;
  while (replies.length < wanted) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += new TextDecoder().decode(value);
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      replies.push(JSON.parse(buffer.slice(0, newline)));
      buffer = buffer.slice(newline + 1);
    }
  }
  proc.stdin.end();
  await proc.exited;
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
    const tools = Object.fromEntries(list.result.tools.map((t: any) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(["scout_radar_snapshot", "scout_session_peek", "session_peek", "session_radar"]);
    expect(tools.session_radar._meta.ui.resourceUri).toBe("ui://scout/radar.html");
    expect(tools.scout_session_peek._meta.ui.visibility).toEqual(["app"]);
    expect(tools.session_radar.annotations.readOnlyHint).toBe(true);

    expect(swept.result.isError).toBeUndefined();
    expect(swept.result._meta["openscout/sweep"].open).toBe(0);
    expect(swept.result.structuredContent.sessions.some((s: any) => s.identity.nativeSessionId === "c-1")).toBe(true);

    expect(peek.result.isError).toBe(true);
    expect(peek.result._meta["openscout/runtime"]).toBe("unavailable");
    expect(peek.result.content[0].text).toContain("scout setup");

    expect(page.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect(page.result.contents[0].text).toContain("<title>Scout Radar</title>");

    expect(other.result.isError).toBe(true);
    expect(other.result.content[0].text).toContain("this machine only");
  });

  test("reads the runtime when it answers, and reports a refusal", async () => {
    const body = {
      schema: "scout.session-radar/v1", nodeId: "air", scannedAt: Date.now(), availability: "available", totalMatched: 1, truncated: false,
      sessions: [{ identity: { nodeId: "air", harness: "claude", nativeSessionId: "r-1" }, links: [{ kind: "agent", id: "tlm" }], title: "Ship the radar", cwd: "/x/scout", repoName: "scout", branch: "main", activity: { state: "waiting_for_approval", lastActivityAt: Date.now(), ageSeconds: 1, activeTool: "Bash" }, headline: "Ship the radar", changedFileCount: 2, hasBlocker: true, blockers: ["Bash: bun run build"] }],
    };
    let refuse = false;
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const url = new URL(request.url);
        seen.push(url.pathname);
        if (url.pathname === "/health") return Response.json({ ok: true });
        if (refuse) return Response.json({ error: "forbidden", hint: "this client may not read sessions" }, { status: 403 });
        return Response.json(body);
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
      expect(seen).toContain("/v1/observed-sessions/radar");

      refuse = true;
      const [refused] = await talk(env, [call(1, "session_radar")]);
      expect(refused.result.isError).toBe(true);
      expect(refused.result.content[0].text).toContain("this client may not read sessions");
    } finally {
      server.stop(true);
    }
  });
});

describe("Scout Radar plugin build", () => {
  test("writes the plugin, the card page and the license into a new folder", () => {
    const out = join(home, "built");
    const files: string[] = buildRadarPlugin(out);
    for (const file of files) expect(existsSync(join(out, file))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(out, ".claude-plugin/plugin.json"), "utf8"));
    const mcp = JSON.parse(readFileSync(join(out, ".mcp.json"), "utf8"));
    expect(manifest.name).toBe("scout-radar");
    expect(mcp.mcpServers["scout-radar"].args).toEqual(["${CLAUDE_PLUGIN_ROOT}/server/radar.mjs"]);
    expect(readFileSync(join(out, "server/radar.html"), "utf8")).toContain("<title>Scout Radar</title>");
    expect(() => buildRadarPlugin(out)).toThrow(/already exists/u);
  });

  test("the README names every path the sweep reads", () => {
    const readme = readFileSync(resolve(REPO, "plugins/radar/README.md"), "utf8");
    for (const path of ["~/.claude/sessions/<pid>.json", ".git/HEAD", "~/.claude/projects/", "~/.codex/session_index.jsonl", "rollout-*.jsonl", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]) {
      expect(readme).toContain(path);
    }
  });
});
