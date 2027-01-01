import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const scripts = dirname(fileURLToPath(import.meta.url));
const runner = join(scripts, "typecheck.mjs");
const cacheDir = resolve(scripts, "..", "node_modules", ".cache", "scout-typecheck");

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scout-typecheck-")));
  t.after(() => {
    for (const name of readdirSync(cacheDir)) {
      if (name.includes(basename(dir))) rmSync(join(cacheDir, name));
    }
    rmSync(dir, { recursive: true });
  });
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { strict: true, types: [], outDir: "dist", rootDir: "src" },
    files: ["src/index.ts"],
  }));
  return dir;
}

function check(dir, env = {}, args = []) {
  const { CI: _ci, ...inherited } = process.env;
  const run = spawnSync(process.execPath, [runner, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...inherited, SCOUT_TYPECHECK_QUEUE_DIR: join(dir, "queue"), ...env },
  });
  return { status: run.status, output: run.stdout + run.stderr };
}

test("a type error fails the first run and every cached run, then clears when fixed", (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "src", "index.ts"), "export const count: number = 'three';\n");
  for (const run of ["cold", "cached"]) {
    const result = check(dir);
    assert.notEqual(result.status, 0, run);
    assert.match(result.output, /error TS2322/, run);
  }
  writeFileSync(join(dir, "src", "index.ts"), "export const count: number = 3;\n");
  assert.equal(check(dir).status, 0);
  assert.equal(check(dir).status, 0);
  assert.ok(!readdirSync(dir).includes("dist"), "a check never emits");
});

test("a check runs inside a queued build", (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "src", "index.ts"), "export {};\n");
  const result = check(dir, { SCOUT_BUILD_QUEUE_ACTIVE: "1" });
  assert.equal(result.status, 0, result.output);
});

test("the slot stays held until the compiler exits", { skip: process.platform === "win32" }, async (t) => {
  const dir = fixture(t);
  const queue = join(dir, "queue");
  // Give the real compiler work to do while the test probes the slot.
  const lines = ["type D = '0'|'1'|'2'|'3'|'4'|'5'|'6'|'7'|'8'|'9';"];
  for (let i = 0; i < 60; i += 1) {
    lines.push(`type N${i} = \`${i}-${"${D}".repeat(4)}\`;`, `export type K${i} = { [P in N${i}]: P }[N${i}];`, `export const v${i}: K${i} = "${i}-0000";`);
  }
  writeFileSync(join(dir, "src", "index.ts"), `${lines.join("\n")}\n`);
  const { CI: _ci, SCOUT_BUILD_QUEUE_ACTIVE: _active, ...env } = process.env;
  const child = spawn(process.execPath, [runner], { cwd: dir, env: { ...env, SCOUT_TYPECHECK_QUEUE_DIR: queue } });
  const closed = new Promise((done) => child.on("close", done));
  await new Promise((resolve, reject) => {
    let stderr = "";
    const cleanup = () => {
      clearTimeout(timer);
      child.stderr.off("data", onData);
      child.off("error", onError);
      child.off("close", onClose);
    };
    const timer = setTimeout(() => {
      cleanup();
      child.kill("SIGKILL");
      reject(new Error(`typecheck runner did not print Admitted within 15s; stderr=${stderr}`));
    }, 15_000);
    const onData = (data) => {
      stderr += String(data);
      if (stderr.includes("Admitted")) {
        cleanup();
        resolve();
      }
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onClose = (code, signal) => {
      cleanup();
      reject(new Error(`typecheck runner exited (${code ?? signal}) before Admitted; stderr=${stderr}`));
    };
    child.stderr.on("data", onData);
    child.once("error", onError);
    child.once("close", onClose);
  });
  const probe = () => spawnSync("python3", ["-c",
    "import fcntl,sys\nwith open(sys.argv[1],'a+') as f:\n fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)",
    join(queue, "slot")]).status !== 0;
  // Admission means the slot is already locked. Probe immediately and
  // throughout compilation, which can finish in less than half a second.
  let heldSamples = 0;
  while (child.exitCode === null) {
    const held = probe();
    await sleep(20);
    if (child.exitCode !== null) break;
    assert.ok(held, "the slot was free while the compiler ran");
    heldSamples += 1;
  }
  assert.equal(await closed, 0);
  assert.ok(heldSamples > 0, "the fixture compiled too quickly to observe the slot");
  assert.equal(probe(), false, "the slot was still locked after the compiler exited");
});

test("unknown arguments are refused", (t) => {
  assert.equal(check(fixture(t), {}, ["--watch"]).status, 2);
});
