import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile, chmod } from "node:fs/promises";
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
      const done = names.filter(name => name.endsWith(".json")).length >= count && !names.some(name => name.endsWith(".part"));
      if ((count > 0 && done) || Date.now() > until) return names.sort();
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  return { dir, socket, spool, run, spooled };
}

function serve(socket: string, status: number, delayMs = 0) {
  const requests: Received[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, body, headers: req.headers });
      setTimeout(() => { res.statusCode = status; res.end(); }, delayMs);
    });
  });
  const next = async (count: number): Promise<Received[]> => {
    const until = Date.now() + 2_000;
    while (requests.length < count && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
    return requests;
  };
  return { server, next, listen: () => new Promise<void>(resolve => server.listen(socket, resolve)) };
}

test("hook posts raw input with its version, event id and process, silently and without the CLI", async () => {
  const { dir, socket, run, spooled } = await setup();
  const { server, next, listen } = serve(socket, 204);
  try {
    await listen();
    expect(await run('{"test":true}')).toEqual({ code: 0, out: "", err: "" });
    const [request] = await next(1);
    expect(request).toMatchObject({ url: "/v1/lifecycle/raw?harness=claude&point=PreToolUse", body: '{"test":true}' });
    expect(request!.headers["x-openscout-hook"]).toBe(String(LIFECYCLE_HOOK_VERSION));
    expect(request!.headers["x-openscout-event"]).toMatch(/^\d+\.\d+$/);
    expect(Number(request!.headers["x-openscout-pid"])).toBeGreaterThan(0);
    expect(request!.headers["x-openscout-agent"] ?? "").toBe("");
    expect(await spooled(0, 300)).toEqual([]);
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
    expect(requests.map(request => request.headers["x-openscout-agent"] ?? "").sort()).toEqual(["", "scout.main"]);
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
});

test("hook spools the event privately, with its header, when the runtime is down", async () => {
  const { dir, spool, run, spooled } = await setup();
  try {
    expect(await run('{"session_id":"s","n":1}', { OPENSCOUT_AGENT: "scout.main", OPENSCOUT_MANAGED_AGENT: "1" })).toEqual({ code: 0, out: "", err: "" });
    const names = await spooled(1);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^\d+\.\d+\.claude\.PreToolUse\.json$/);
    const text = await readFile(join(spool, names[0]!), "utf8");
    expect(text).toMatch(new RegExp(`^v=${LIFECYCLE_HOOK_VERSION} pid=\\d+ agent=scout\\.main\\n\\{"session_id":"s","n":1\\}$`));
    expect((await stat(join(spool, names[0]!))).mode & 0o777).toBe(0o600);
    expect((await stat(spool)).mode & 0o777).toBe(0o700);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a post that times out and its spooled copy carry the same event id", async () => {
  const { dir, socket, run, spooled } = await setup();
  // The runtime takes the event but answers after curl has given up.
  const { server, next, listen } = serve(socket, 204, 6_500);
  try {
    await listen();
    await run('{"session_id":"s"}');
    const [request] = await next(1);
    const names = await spooled(1, 8_000);
    expect(names).toHaveLength(1);
    expect(names[0]!.startsWith(`${request!.headers["x-openscout-event"]}.`)).toBe(true);
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
}, 15_000);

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

test("hook measures the size limit in bytes and leaves nothing behind", async () => {
  const { dir, spool, run, spooled } = await setup();
  try {
    // Two bytes per character: under the limit in characters, over it in bytes.
    expect(await run(JSON.stringify({ big: "é".repeat(LIFECYCLE_SPOOL_MAX_BYTES / 2) }))).toEqual({ code: 0, out: "", err: "" });
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(await readdir(spool).catch(() => [])).toEqual([]);
    expect(await spooled(0, 100)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
