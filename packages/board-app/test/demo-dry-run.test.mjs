// The recorded dry-run harness runs every step against a real local board (--fast moves the board's clock).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("scripts/demo-dry-run.mjs --auto --fast --exit: all six steps, fencing included", async () => {
  const child = spawn(process.execPath, [`${root}scripts/demo-dry-run.mjs`, "--auto", "--fast", "--exit", "--pause", "0", "--port", "0", "--board-port", "0"], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise((r) => child.on("exit", r));
  const plain = out.replace(/\x1b\[[0-9;]*m/g, "");
  assert.equal(code, 0, plain);
  for (const s of ["1/6  Claim", "2/6  Restart + Renew", "3/6  Expiry", "4/6  Fencing", "5/6  Block", "6/6  Complete + Unlock", "Done."]) assert.ok(plain.includes(s), s);
  assert.match(plain, /claim #\d+: #\d+ claimed by local:user:ops\+worker-a \(epoch 1\)/);
  assert.match(plain, /\(mode 600\)/);
  assert.match(plain, /claim_lost  task #\d+ · stale epoch 1 · now epoch 2 held by local:user:ops\+worker-b/);
  assert.match(plain, /claimed by local:user:ops\+worker-b \(epoch 3\)/);
  assert.match(plain, /ready now: #\d+ Review the parser fix/);
  assert.doesNotMatch(plain, /step failed/);
});
