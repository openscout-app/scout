import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(readFileSync(resolve(packageDirectory, "package.json"), "utf8"));
const readme = readFileSync(resolve(packageDirectory, "README.md"), "utf8");

test("npm metadata points visitors to the OpenScout project", () => {
  assert.equal(packageJson.homepage, "https://openscout.app");
  assert.deepEqual(packageJson.repository, {
    type: "git",
    url: "git+https://github.com/openscout-app/scout.git",
    directory: "packages/cli",
  });
  assert.deepEqual(packageJson.bugs, { url: "https://github.com/openscout-app/scout/issues" });
  assert.match(packageJson.description, /^A local-first runtime for coding agents\./);
  assert.match(packageJson.description, /Coordinate Claude Code, Codex/);
  assert.match(packageJson.description, /across projects and machines/);
  assert.equal(packageJson.engines?.bun, ">=1.4.4");
  assert.ok(packageJson.files?.includes("NOTICE"), "NOTICE must ship with the Apache-2.0 package");

  for (const keyword of ["ai-agents", "agent-coordination", "local-first", "claude-code", "codex"]) {
    assert.ok(packageJson.keywords?.includes(keyword), `missing npm keyword: ${keyword}`);
  }
});

test("npm README keeps the branded product introduction", () => {
  assert.match(readme, /src="https:\/\/openscout\.app\/og\.png"/);
  assert.match(readme, /Coordinate Claude Code, Codex, Cursor, OpenCode, Kimi, Grok, Pi, and Devin\./);
  assert.match(readme, /https:\/\/openscout\.app\/docs\/quickstart/);
  assert.match(readme, /https:\/\/openscout\.app\/contact/);
  assert.match(readme, /The Rust TUI launched by `scout tui`.*not installed by/s);
});
