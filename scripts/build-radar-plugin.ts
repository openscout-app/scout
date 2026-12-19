/**
 * Builds the Scout Radar plugin for Claude Code into a new folder:
 *
 *   bun scripts/build-radar-plugin.ts <new folder>
 *   claude plugin install <new folder>
 *
 * The plugin is `plugins/radar/` plus the Radar card page from the CLI build
 * and the repository license. Its server has no dependencies.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const source = resolve(root, "plugins/radar");

const FILES: Array<[from: string, to: string]> = [
  [resolve(source, ".claude-plugin/plugin.json"), ".claude-plugin/plugin.json"],
  [resolve(source, ".mcp.json"), ".mcp.json"],
  [resolve(source, "skills/radar/SKILL.md"), "skills/radar/SKILL.md"],
  [resolve(source, "README.md"), "README.md"],
  [resolve(source, "server/radar.mjs"), "server/radar.mjs"],
  [resolve(root, "packages/cli/src/mcp/apps/html/radar.html"), "server/radar.html"],
  [resolve(root, "LICENSE"), "LICENSE"],
];

/** Writes the plugin into `out`, which must not exist yet, and returns the files written. */
export function buildRadarPlugin(out: string, { dryRun = false } = {}): string[] {
  const target = resolve(out);
  if (existsSync(target)) throw new Error(`${target} already exists. Pass a new folder, so no stale file ships.`);
  const manifest = JSON.parse(readFileSync(resolve(source, ".claude-plugin/plugin.json"), "utf8")) as { version: string };
  const server = readFileSync(resolve(source, "server/radar.mjs"), "utf8");
  const serverVersion = server.match(/^const VERSION = "([^"]+)";$/mu)?.[1];
  if (serverVersion !== manifest.version) {
    throw new Error(`plugin.json says ${manifest.version} but server/radar.mjs says ${serverVersion ?? "nothing"}. Keep them the same.`);
  }
  // Validate the exact bytes that ship, including the shared card from the CLI.
  const files = FILES.map(([from, to]) => ({ to, bytes: readFileSync(from) }));
  const hashes = JSON.parse(readFileSync(resolve(root, "packages/cli/src/mcp/apps/html/manifest.json"), "utf8"));
  const page = files.find(file => file.to === "server/radar.html")!;
  if (createHash("sha256").update(page.bytes).digest("hex") !== hashes["radar.html"]) {
    throw new Error("Radar card does not match the CLI manifest. Check the generated MCP Apps.");
  }
  if (dryRun) return files.map(file => file.to);
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(target);
  for (const { to, bytes } of files) {
    const dest = resolve(target, to);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes, { flag: "wx" });
  }
  return FILES.map(([, to]) => to);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dryRun = args[0] === "--dry-run";
  if (dryRun) args.shift();
  const [out] = args;
  if (!out || args.length !== 1 || out.startsWith("-")) {
    throw new Error("Usage: bun scripts/build-radar-plugin.ts [--dry-run] <new folder>");
  }
  const files = buildRadarPlugin(out, { dryRun });
  console.log(`${dryRun ? "Would build" : "Built"} the Scout Radar plugin in ${resolve(out)}: ${files.join(", ")}`);
}
