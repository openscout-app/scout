import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { lifecycleWrapper } from "./wrapper.js";

test("wrapper posts raw input without stdout, CLI startup, or broker dependency", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scout-lifecycle-"));
  const socket = join(dir, "broker.sock"), script = join(dir, "hook.sh");
  let resolveRequest!: (value: { url?: string; body: string }) => void;
  const received = new Promise<{ url?: string; body: string }>(resolve => { resolveRequest = resolve; });
  const server = createServer((req, res) => { let body = ""; req.on("data", chunk => { body += chunk; }); req.on("end", () => { resolveRequest({ url: req.url, body }); res.statusCode = 500; res.end("failure page"); }); });
  try {
    await new Promise<void>(resolve => server.listen(socket, resolve));
    await writeFile(script, lifecycleWrapper(socket)); await chmod(script, 0o755);
    const run = () => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
      const child = spawn(script, ["claude", "PreToolUse"]); let out = "", err = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.stderr.on("data", chunk => { err += chunk; });
      child.on("close", code => resolve({ code, out, err })); child.stdin.end('{"test":true}');
    });
    expect(await run()).toEqual({ code: 0, out: "", err: "" });
    expect(await Promise.race([received, new Promise(resolve => setTimeout(() => resolve(null), 2000))])).toEqual({ url: "/v1/lifecycle/raw?harness=claude&point=PreToolUse", body: '{"test":true}' });
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(await run()).toEqual({ code: 0, out: "", err: "" });
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
});
