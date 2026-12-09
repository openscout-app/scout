import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { spawn } from "node:child_process";
import { LIFECYCLE_HOOK_VERSION, LIFECYCLE_SPOOL_MAX_BYTES, lifecycleWrapper } from "./wrapper.js";

type Received = { url?: string; body: string; headers: IncomingHttpHeaders };

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "scout-lifecycle-"));
  const socket = join(dir, "broker.sock"), script = join(dir, "hook.sh"), spool = join(dir, "spool");
  await writeFile(script, lifecycleWrapper(socket, spool)); await chmod(script, 0o755);
  const run = (input: string, env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    const child = spawn(script, ["claude", "PreToolUse"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } }); let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    child.on("close", code => resolve({ code, out, err })); child.stdin.end(input);
  });
  /** Waits for the background subshell to leave the spool as it will stay. */
  const spooled = async (count: number, waitMs = 3_000): Promise<string[]> => {
    const until = Date.now() + waitMs;
    for (;;) {
      const names = await readdir(spool).catch(() => [] as string[]);
      if (names.filter(name => name.endsWith(".json")).length >= count || Date.now() > until) return names.sort();
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  return { dir, socket, spool, run, spooled };
}

function serve(socket: string, status: number) {
  const requests: Received[] = [];
  let notify: (() => void) | undefined;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { requests.push({ url: req.url, body, headers: req.headers }); res.statusCode = status; res.end(); notify?.(); });
  });
  const next = (count: number) => new Promise<Received[]>(resolve => {
    const check = () => { if (requests.length >= count) resolve(requests); };
    notify = check; check();
    setTimeout(() => resolve(requests), 2_000);
  });
  return { server, next, listen: () => new Promise<void>(resolve => server.listen(socket, resolve)) };
}

test("hook posts raw input with its version and process, silently and without the CLI", async () => {
  const { dir, socket, run, spooled } = await setup();
  const { server, next, listen } = serve(socket, 204);
  try {
    await listen();
    expect(await run('{"test":true}')).toEqual({ code: 0, out: "", err: "" });
    const [request] = await next(1);
    expect(request).toMatchObject({ url: "/v1/lifecycle/raw?harness=claude&point=PreToolUse", body: '{"test":true}' });
    expect(request!.headers["x-openscout-hook"]).toBe(String(LIFECYCLE_HOOK_VERSION));
    expect(Number(request!.headers["x-openscout-pid"])).toBeGreaterThan(0);
    expect(request!.headers["x-openscout-agent"]).toBeUndefined();
    expect(await spooled(0, 200)).toEqual([]);
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
});

test("hook names the Scout agent only in sessions Scout launched", async () => {
  const { dir, socket, run } = await setup();
  const { server, next, listen } = serve(socket, 204);
  try {
    await listen();
    await run("{}", { OPENSCOUT_AGENT: "not-managed" });
    await run("{}", { OPENSCOUT_AGENT: "scout.main", OPENSCOUT_MANAGED_AGENT: "1" });
    const requests = await next(2);
    expect(requests.map(request => request.headers["x-openscout-agent"]).sort()).toEqual(["scout.main", undefined].sort());
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
});

test("hook spools the event, whole and named, when the runtime is down", async () => {
  const { dir, spool, run, spooled } = await setup();
  try {
    expect(await run('{"session_id":"s","n":1}')).toEqual({ code: 0, out: "", err: "" });
    const names = await spooled(1);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\d+\.\d+\.claude\.PreToolUse\.json$/);
    expect(await readFile(join(spool, names[0]!), "utf8")).toBe('{"session_id":"s","n":1}');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("hook spools the event when the runtime answers with a failure", async () => {
  const { dir, socket, run, spooled } = await setup();
  const { server, next, listen } = serve(socket, 500);
  try {
    await listen();
    await run('{"session_id":"s"}');
    await next(1);
    expect(await spooled(1)).toHaveLength(1);
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
});

test("hook does not spool an event over the size limit", async () => {
  const { dir, run, spooled } = await setup();
  try {
    expect(await run(JSON.stringify({ big: "x".repeat(LIFECYCLE_SPOOL_MAX_BYTES) }))).toEqual({ code: 0, out: "", err: "" });
    expect(await spooled(1, 1_500)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
