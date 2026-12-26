import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkDocs } from "./check-agent-docs";

let root: string;
function put(path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const pairing = "docs/agent/pairing-runtime.agent.md";
const daemon = "docs/agent/scoutd.agent.md";
const ports = "docs/local-ports.md";
const guide = "docs/guide.md";
const otlp = "| OTLP ingest (default-on) | `43160` |";
const mcp = "| Shared MCP | `43115` |";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "agent-docs-"));
  put("packages/pairing/package.json", JSON.stringify({ exports: { ".": "./index.js", "./host": "./host.js" } }));
  put("docs/agent/INDEX.agent.md", "[pairing](./pairing-runtime.agent.md)\n[daemon](scoutd.agent.md)");
  put(pairing, "`@openscout/pairing` exports `.`, `./host`\n`packages/pairing/package.json`");
  put(daemon, "`~/Library/LaunchAgents/app.openscout.plist`");
  put(ports, otlp + "\n" + mcp);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("checks only active commands and concrete spec paths", () => {
  put("docs/agent/notes/draft.agent.md", "`scripts/missing.ts`");
  put(daemon, "app.openscout.plist\n`docs/local-ports.md#ports` `crates/*` `scripts/<tool>.ts`");
  put("docs/plans/sample-failure-ledger.md", "scout send old");
  put(guide, [
    "scout ask --to example.local", "## Migration", "### Before", "scout tell old",
    "## Removed", "scout send old", "## Changelog", "scout tell old", "## Ledger", "scout send old",
  ].join("\n"));
  expect(checkDocs(root)).toEqual([]);
});

test.each([
  ["docs/agent/new.agent.md", "New spec", "index", 1],
  [daemon, "app.openscout.plist\n`scripts/missing.ts`", "path", 2],
  [pairing, "`./unknown`", "pairing", 1],
  [pairing, "`@openscout/pairing/unknown`", "pairing", 1],
  [ports, otlp.replace("43160", "43115") + "\n" + mcp, "ports", 1],
  [ports, otlp.replace("default-on", "optional") + "\n" + mcp, "ports", 1],
  [ports, otlp + "\n" + mcp.replace("43115", "43160"), "ports", 2],
  [ports, otlp, "ports", 1],
  [daemon, "wrong.plist", "plist", 1],
  [daemon, "app.openscout.plist\ncom.openscout.scoutd.plist", "plist", 2],
  [guide, "We removed `scout tell`. Run `scout send now`.", "removed-cli", 1],
  [guide, "## Migration\n## Now\n`scout send --to x`", "removed-cli", 3],
  [pairing, "```sh\n# Removed\nscout tell --to x\n```", "removed-cli", 3],
  [guide, "/Users/example/dev", "public", 1],
  [guide, "https://github.com/arach/example", "public", 1],
  [guide, "scout-platform", "public", 1],
  [pairing, "scout-studies", "public", 1],
  ["docs/plans/demo-failure-ledger.md", "https://personal-device.local:80", "public", 1],
] as const)("%s rejects %s", (file, content, rule, line) => {
  put(file, content);
  const errors = checkDocs(root);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain(`${file}:${line} [${rule}] expected`);
  expect(errors[0]).toContain("; found ");
});
