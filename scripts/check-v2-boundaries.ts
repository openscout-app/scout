#!/usr/bin/env bun
// Mechanical boundary gate enforcing Scout v2 architectural invariants:
//   1. @openscout/core has ZERO imports from legacy @openscout/runtime, @openscout/adapters, @openscout/mesh, or @openscout/agent-sessions.
//   2. @openscout/core has ZERO hardcoded harness, transport, mesh-route, or external surface names.
//   3. @openscout/core store uses explicit columns only (ZERO `SELECT *`).
//   4. @openscout/mesh and @openscout/adapters have ZERO imports from legacy @openscout/runtime.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");

function walkTs(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkTs(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) results.push(full);
  }
  return results;
}

const violations: string[] = [];

const FORBIDDEN_CORE_IMPORTS = /from\s+["']@openscout\/(runtime|adapters|mesh|cli|pairing|agent-sessions)/u;
const FORBIDDEN_CORE_NAMES =
  /\b(claude|codex|antigravity|kimi|grok|opencode|devin|tmux|herdr|orca|relay-agents\.json|codex_app_server|claude_stream_json|pi_rpc|meshHandler)\b|\/v2\/mesh/iu;

for (const file of walkTs(join(ROOT, "packages/core/src"))) {
  const content = readFileSync(file, "utf8");
  const rel = relative(ROOT, file);
  if (FORBIDDEN_CORE_IMPORTS.test(content)) {
    violations.push(`${rel}: forbidden cross-layer import in @openscout/core`);
  }
  const lines = content.split(/\r?\n/u);
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
    const match = FORBIDDEN_CORE_NAMES.exec(line);
    if (match) {
      violations.push(`${rel}:${idx + 1}: hardcoded harness/transport/surface/mesh reference "${match[0]}" in @openscout/core`);
    }
    if (/SELECT\s+\*\s+FROM/i.test(line)) {
      violations.push(`${rel}:${idx + 1}: forbidden SELECT * in @openscout/core`);
    }
  });
}

const FORBIDDEN_LEGACY_IMPORT = /from\s+["']@openscout\/runtime/u;
for (const pkg of ["packages/mesh/src", "packages/adapters/src"]) {
  for (const file of walkTs(join(ROOT, pkg))) {
    const content = readFileSync(file, "utf8");
    if (FORBIDDEN_LEGACY_IMPORT.test(content)) {
      violations.push(`${relative(ROOT, file)}: forbidden import of legacy @openscout/runtime`);
    }
  }
}

if (violations.length > 0) {
  console.error("v2 boundary check FAILED:");
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(
  "v2 boundary check passed: @openscout/core has 0 legacy/adapter/mesh imports, 0 hardcoded names, and 0 SELECT *; mesh & adapters have 0 legacy runtime imports.",
);
