import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveRuntimeScoutCliInvocation, resolveScoutCliBundledEntry } from "./setup.js";

const saved = process.env.OPENSCOUT_SCOUT_COMMAND;
afterEach(() => {
  if (saved === undefined) delete process.env.OPENSCOUT_SCOUT_COMMAND;
  else process.env.OPENSCOUT_SCOUT_COMMAND = saved;
});

test("a hook runs the CLI beside this runtime, preferring bundled dist/main.mjs over raw src/main.ts", () => {
  delete process.env.OPENSCOUT_SCOUT_COMMAND;
  const invocation = resolveRuntimeScoutCliInvocation();
  expect(invocation).toMatch(/\/packages\/cli\/(dist\/main\.mjs|src\/main\.ts)'$/);
  expect(invocation!.startsWith("'")).toBe(true);
});

test("resolveScoutCliBundledEntry finds bundled dist/main.mjs from both runtime/src and dist/runtime layouts", () => {
  const root = mkdtempSync(join(tmpdir(), "scout-cli-bundled-"));
  try {
    const cliDist = join(root, "packages", "cli", "dist");
    const runtimeSrc = join(root, "packages", "runtime", "src");
    const distRuntime = join(cliDist, "runtime");
    mkdirSync(distRuntime, { recursive: true });
    mkdirSync(runtimeSrc, { recursive: true });
    const mainMjs = join(cliDist, "main.mjs");
    writeFileSync(mainMjs, "// bundled\n");

    expect(resolveScoutCliBundledEntry(distRuntime)).toBe(mainMjs);
    expect(resolveScoutCliBundledEntry(runtimeSrc)).toBe(mainMjs);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit OPENSCOUT_SCOUT_COMMAND still wins", () => {
  process.env.OPENSCOUT_SCOUT_COMMAND = "/opt/scout/bin/scout";
  expect(resolveRuntimeScoutCliInvocation()).toBe("/opt/scout/bin/scout");
});
