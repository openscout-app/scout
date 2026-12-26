import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { OPENSCOUT_PROD_PORTS } from "../packages/runtime/src/instance";
import { DEFAULT_OTLP_PORT } from "../packages/runtime/src/otlp/config";

const index = "docs/agent/INDEX.agent.md";
const pairing = "docs/agent/pairing-runtime.agent.md";
const daemon = "docs/agent/scoutd.agent.md";
const ports = "docs/local-ports.md";

// Existing public integration links, sample home paths and a legacy repo example.
// Pin each line once (SHA-256 prefix) rather than exempting guides or copying
// private examples here. Delete entries as those guides are cleaned up.
const baseline = [
  "docs/integrations.md:c0c98abfe8a09785",
  "docs/integrations.md:221236ad3e842847",
  "docs/integrations.md:9705f6fd00e7274a",
  "docs/integrations.md:dec253ea84dd6162",
  "docs/operator-attention-and-unblock.md:74c7d698bc090f36",
  "docs/operator-attention-and-unblock.md:59f34d03e3314a5d",
  "docs/operator-attention-and-unblock.md:c457f9d05d3e0814",
  "docs/specs/skill-coordination.md:d2bf7636d3518a7c",
  "docs/specs/skill-coordination.md:0f9298fcc13296c7",
];

function publicLeak(line: string) {
  const match = line.match(/\/Users\/|github\.com\/arach\/|scout-(?:platform|studies)/i);
  if (match) return match[0];
  // Scout's local domains and the neutral host examples in the guides.
  for (const [host] of line.matchAll(/\b[\w-]+(?:\.[\w-]+)*\.local\b/gi)) {
    if (!/^(?:example|build-host|scout|chat\.scout)\.local$/i.test(host)) return host;
  }
}

export function checkDocs(root: string): string[] {
  const errors: string[] = [];
  const allowed = new Set(baseline);
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const files = new Set(new Bun.Glob("docs/**/*.{md,mdx}").scanSync({ cwd: root }));
  for (const file of [index, pairing, daemon, ports]) {
    if (!files.has(file)) errors.push(`${file}:1 [required] expected document, found no file`);
  }
  const links = new Set(Array.from((files.has(index) ? read(index) : "")
    .matchAll(/\[[^\]]*\]\((?:\.\/)?([^/)#]+\.agent\.md)(?:#[^)]*)?\)/g), m => m[1]));
  const exports = JSON.parse(read("packages/pairing/package.json")).exports ?? {};

  for (const file of files) {
    const spec = /^docs\/agent\/[^/]+\.agent\.md$/.test(file);
    const ledger = /^docs\/plans\/[^/]+-failure-ledger\.md$/.test(file);
    const lines = read(file).split(/\r?\n/);
    function fail(n: number, rule: string, expected: string, observed: string) {
      errors.push(`${file}:${n} [${rule}] expected ${expected}; found ${observed}`);
    }
    if (spec && file !== index && !links.has(basename(file))) {
      fail(1, "index", `link in ${index}`, "unlisted spec");
    }
    let historical = 0;
    let fence = "";
    let hasPlist = false;
    for (const [i, line] of lines.entries()) {
      const n = i + 1;
      const leak = publicLeak(line);
      if (leak && !allowed.delete(file + ":" + createHash("sha256").update(line).digest("hex").slice(0, 16))) {
        fail(n, "public", "neutral public example", leak);
      }

      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
      if (marker && !fence) fence = marker;
      else if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      const heading = !fence && line.match(/^ {0,3}(#{1,6})\s+(.+)/);
      if (heading && (!historical || heading[1].length <= historical)) {
        historical = /\b(removed|removals?|migration|migrating|changelog|change log|ledger)\b/i.test(heading[2])
          ? heading[1].length : 0;
      }
      // Inline removal notes can appear outside a historical section.
      const active = line.replace(/\bremoved(?:\.\*\*| verb[^.`]*?)?\s+`scout (?:send|tell)[^`]*`/gi, "");
      const verb = active.match(/\bscout\s+(send|tell)(?![\w-])/);
      if (verb && !ledger && !historical) {
        fail(n, "removed-cli", "scout ask or scout reply", verb[0]);
      }

      if (!spec) continue;
      for (const [, path] of line.matchAll(/`((?:packages|crates|scripts|docs)\/[^\s`#]+)(?:#[^`]+)?`/g)) {
        if (!/\*|<[^>]+>/.test(path) && !existsSync(join(root, path))) {
          fail(n, "path", "existing repository path", path);
        }
      }
      if (file === pairing) {
        for (const m of line.matchAll(/@openscout\/pairing(\/[\w./-]+)?|`(\.(?:\/[\w./-]+)?)`/g)) {
          const key = m[2] ?? "." + (m[1] ?? "");
          if (!Object.hasOwn(exports, key) || exports[key] === null) {
            fail(n, "pairing", "published package export", key);
          }
        }
      }
      if (file === daemon) {
        hasPlist ||= /\bapp\.openscout\.plist\b/.test(line);
        if (line.includes("com.openscout.scoutd.plist")) {
          fail(n, "plist", "app.openscout.plist", "com.openscout.scoutd.plist");
        }
      }
    }
    if (file === daemon && !hasPlist) fail(1, "plist", "app.openscout.plist", "no reference");
    if (file === ports) {
      for (const [label, port] of [
        ["OTLP ingest (default-on)", DEFAULT_OTLP_PORT],
        ["Shared MCP", OPENSCOUT_PROD_PORTS.mcp],
      ] as const) {
        const row = lines.findIndex(line => line.split("|")[1]?.trim().startsWith(label.split(" (")[0]));
        const cells = lines[row]?.split("|").map(s => s.trim());
        if (cells?.[1] !== label || cells[2]?.replaceAll("`", "") !== String(port)) {
          fail(row + 1 || 1, "ports", `${label} on ${port}`, lines[row] ?? "no row");
        }
      }
    }
  }
  return errors.sort();
}

if (import.meta.main) {
  const errors = checkDocs(join(import.meta.dir, ".."));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else console.log("Agent docs and public guides checked.");
}
