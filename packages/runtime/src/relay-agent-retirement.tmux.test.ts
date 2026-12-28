import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEndpoint, InvocationRequest } from "@openscout/protocol";

import { idleRelayAgentSessionCandidates, RelayAgentSessionReaper } from "./broker-relay-agent-reaper.js";
import { readClaudeWorkerTurn } from "./harness-adapter/worker-turn.js";
import { invokeLocalAgentEndpoint, listScoutLaunchedTmuxActivity, SCOUT_LAUNCHED_TMUX_OPTION, sleepLocalAgentSession } from "./local-agents.js";
import { createRuntimeRegistrySnapshot } from "./registry.js";
import { buildRelayAgentWatchdogDirectives } from "./relay-agent-watchdog.js";
import { resolveScoutdProbesSocketPath } from "./system-probes/scoutd-client.js";

/** A real tmux server on a private socket directory: the user's own server is never touched. */
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
const SESSION = "session-retire-test";
const ENV_KEYS = ["TMUX", "TMUX_TMPDIR", "OPENSCOUT_TMUX_SOCKET", "CLAUDE_CONFIG_DIR", "OPENSCOUT_SUPPORT_DIRECTORY", "OPENSCOUT_PROBES_SOCKET", "OPENSCOUT_SECRET_BIN", "PATH"] as const;

/**
 * Draws Claude's composer, keeps Claude's session record, and logs each launch
 * and prompt. It opens the session named by --resume, or a new one.
 */
const STAND_IN_CLAUDE = `
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const root = process.env.STAND_IN_ROOT;
const args = process.argv.slice(2);
const at = args.indexOf("--resume");
const sessionId = at < 0 ? "brand-new" : args[at + 1];
const log = (entry) => appendFileSync(root + "/claude.log", JSON.stringify(entry) + "\\n");
const run = (cmd, a) => spawnSync(cmd, a, { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.trim();
const record = (status) => {
  mkdirSync(root + "/claude/sessions", { recursive: true });
  writeFileSync(root + "/claude/sessions/" + process.pid + ".json", JSON.stringify({
    pid: process.pid, sessionId, kind: "interactive", status, statusUpdatedAt: Date.now(), cwd: process.cwd(),
    procStart: run("ps", ["-p", String(process.pid), "-o", "lstart="]),
    tmux: run("tmux", ["display-message", "-p", "-t", process.env.TMUX_PANE, "#{session_name}:#{window_id}.#{pane_id}"]) }));
};
const draw = (text) => process.stdout.write("\\x1b[2J\\x1b[H\\x1b[?2004h" + "\u2500".repeat(40) + "\\r\\n\u276f " + text + "\\r\\n" + "\u2500".repeat(40) + "\\r\\n");
let text = "";
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
  const data = chunk.toString();
  if (data === "\\r") { log({ prompt: text }); text = ""; record("busy"); return draw(""); }
  text += data.replaceAll("\\x1b[200~", "").replaceAll("\\x1b[201~", "");
  draw("[Pasted text #1]");
});
log({ launched: sessionId });
record("idle");
draw("");
`;

describe.skipIf(!hasTmux)("retiring a real tmux worker", () => {
  let root = "";
  let saved: Record<string, string | undefined> = {};
  const tmux = (...args: string[]) => spawnSync("tmux", args, { encoding: "utf8" });
  const alive = (pid: number) => spawnSync("kill", ["-0", String(pid)]).status === 0;
  async function until(check: () => boolean, what: string) {
    for (let i = 0; i < 100; i++) { if (check()) return; await Bun.sleep(50); }
    throw new Error(`timed out waiting for ${what}`);
  }

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    // tmux socket paths have a short length limit.
    root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "sr-"));
    for (const key of ENV_KEYS) { if (key !== "PATH") delete process.env[key]; }
    process.env.TMUX_TMPDIR = root;
    // Without this, tmux verbs go to the installed scoutd, which runs them on
    // the user's own tmux server.
    process.env.OPENSCOUT_PROBES_SOCKET = join(root, "no-scoutd.sock");
    if (resolveScoutdProbesSocketPath() !== join(root, "no-scoutd.sock")) throw new Error("test would reach a live scoutd");
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(root, "support");
    mkdirSync(join(root, "claude", "sessions"), { recursive: true });
  });
  afterEach(() => {
    if (process.env.TMUX_TMPDIR === root) tmux("kill-server");
    for (const key of ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    rmSync(root, { recursive: true, force: true });
  });

  /** A stand-in harness: a parent in the pane, a helper child, and the real watchdog loop. */
  async function launch(): Promise<{ pid: number; pids: number[] }> {
    const script = join(root, "launch.sh");
    const pids = join(root, "pids");
    writeFileSync(join(root, "harness.sh"), `sleep 600 & echo $! >> ${pids}\necho $$ >> ${pids}\nwait\n`);
    writeFileSync(script, ["#!/bin/bash", "set -uo pipefail",
      ...buildRelayAgentWatchdogDirectives({ sessionName: SESSION, heartbeatPath: join(root, "beat"), pollSeconds: 1 }),
      `echo $! >> ${pids}`, `exec bash ${join(root, "harness.sh")}`].join("\n"));
    expect(tmux("new-session", "-d", "-s", SESSION, `exec bash ${script}`).status).toBe(0);
    tmux("set-option", "-t", SESSION, SCOUT_LAUNCHED_TMUX_OPTION, "1");
    const read = () => { try { return readFileSync(pids, "utf8").trim().split("\n").map(Number); } catch { return []; } };
    await until(() => read().length === 3, "the worker's processes");
    return { pid: Number(tmux("display-message", "-p", "-t", SESSION, "#{pane_pid}").stdout), pids: read() };
  }

  function claudeSays(pid: number, status: string, statusUpdatedAt: number) {
    const pane = tmux("display-message", "-p", "-t", SESSION, "#{session_name}:#{window_id}.#{pane_id}").stdout.trim();
    const procStart = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.trim();
    writeFileSync(join(root, "claude", "sessions", `${pid}.json`), JSON.stringify({
      pid, sessionId: "native-1", kind: "interactive", tmux: pane, procStart, status, statusUpdatedAt }));
  }

  const reaper = () => new RelayAgentSessionReaper({
    snapshot: () => createRuntimeRegistrySnapshot(),
    listTmuxSessions: async () => [...(await listScoutLaunchedTmuxActivity()).keys()]
      .map((name) => ({ name, attached: 0, createdAtMs: 1, activityAtMs: 1, launchedByScout: true })),
    listSessionOwners: async () => new Map([[SESSION, SESSION]]),
    readTurn: (name) => readClaudeWorkerTurn(name),
    killSession: sleepLocalAgentSession,
    idleTtlMs: 60_000,
  });

  test("a busy worker survives a sweep; an idle one goes, with its helper and watchdog", async () => {
    const worker = await launch();
    claudeSays(worker.pid, "busy", 1);
    expect(await reaper().sweep("periodic")).toBe(0);
    expect(worker.pids.every(alive)).toBe(true);

    claudeSays(worker.pid, "idle", Date.now() - 120_000);
    expect(await reaper().sweep("periodic")).toBe(1);
    await until(() => !worker.pids.some(alive), "every process of the worker to exit");
    expect(tmux("has-session", "-t", SESSION).status).not.toBe(0);
  }, 20_000);

  test("a worker with no matching harness record is left alone", async () => {
    const worker = await launch();
    expect(await readClaudeWorkerTurn(SESSION)).toEqual({ state: "unknown" });
    expect(await reaper().sweep("periodic")).toBe(0);
    expect(alive(worker.pid)).toBe(true);
  }, 20_000);

  test("a launched session reports its window's last output, not its creation time", async () => {
    await launch();
    const [name, activity] = [...await listScoutLaunchedTmuxActivity()][0]!;
    expect(name).toBe(SESSION);
    expect(Math.abs(Date.now() - activity!)).toBeLessThan(15_000);
    expect(idleRelayAgentSessionCandidates({
      sessions: [{ name, attached: 0, createdAtMs: 1, activityAtMs: activity, launchedByScout: true }],
      owners: new Map([[SESSION, SESSION]]), snapshot: createRuntimeRegistrySnapshot(), idleTtlMs: 60_000,
    })).toEqual([]);
  }, 20_000);

  test("a new ask to a retired worker reopens the same session", async () => {
    const bin = join(root, "bin");
    const project = join(root, "project");
    mkdirSync(bin);
    mkdirSync(project);
    writeFileSync(join(root, "claude.cjs"), STAND_IN_CLAUDE);
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nSTAND_IN_ROOT=${root} exec ${process.execPath} ${join(root, "claude.cjs")} "$@"\n`);
    chmodSync(join(bin, "claude"), 0o755);
    process.env.PATH = `${bin}:${saved.PATH}`;
    // The launch must not read a stored sign-in.
    process.env.OPENSCOUT_SECRET_BIN = "/usr/bin/false";
    // A login shell can put the real Claude first on PATH, so panes run plain sh.
    // The first session starts the server; it keeps the options and environment.
    expect(tmux("new-session", "-d", "-s", "keeper", "exec sleep 600").status).toBe(0);
    tmux("set-option", "-g", "default-shell", "/bin/sh");
    tmux("new-session", "-d", "-s", "which", `command -v claude > ${root}/which`);
    const which = () => { try { return readFileSync(join(root, "which"), "utf8").trim(); } catch { return ""; } };
    await until(() => which() !== "", "the pane's PATH");
    expect(which()).toBe(join(bin, "claude"));
    const log = () => { try { return readFileSync(join(root, "claude.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line)); } catch { return []; } };

    const endpoint = { id: "endpoint-retire", agentId: "retire-test", nodeId: "node", harness: "claude", transport: "tmux",
      state: "idle", sessionId: SESSION, cwd: realpathSync(project), projectRoot: realpathSync(project),
      metadata: { cardless: true, placement: "background", tmuxSession: SESSION, externalSessionId: "native-1" } } as unknown as AgentEndpoint;
    const worker = await launch();
    claudeSays(worker.pid, "idle", Date.now() - 120_000);
    expect(await reaper().sweep("periodic")).toBe(1);
    await until(() => !worker.pids.some(alive), "the worker to exit");

    await invokeLocalAgentEndpoint(endpoint, { id: "inv-1", requesterId: "operator", requesterNodeId: "node",
      targetAgentId: "retire-test", action: "wake", task: "one more thing", ensureAwake: true, stream: false, createdAt: Date.now(),
      execution: { harness: "claude", session: "existing", targetSessionId: "native-1" } } as unknown as InvocationRequest);
    expect(log().filter((entry) => entry.launched)).toEqual([{ launched: "native-1" }]);
    expect(log().at(-1).prompt).toContain("one more thing");
  }, 60_000);
});
