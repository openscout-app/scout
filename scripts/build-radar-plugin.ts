/**
 * Builds the Scout Radar plugin for Claude Code into a new folder:
 *
 *   bun scripts/build-radar-plugin.ts <new folder>
 *   claude plugin install <new folder>
 *
 * The plugin is `plugins/radar/` plus the Radar card page from the CLI build
 * and the repository license. Its server has no dependencies.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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
export function buildRadarPlugin(out: string): string[] {
  const target = resolve(out);
  if (existsSync(target)) throw new Error(`${target} already exists. Pass a new folder, so no stale file ships.`);
  const manifest = JSON.parse(readFileSync(resolve(source, ".claude-plugin/plugin.json"), "utf8")) as { version: string };
  const server = readFileSync(resolve(source, "server/radar.mjs"), "utf8");
  const serverVersion = server.match(/^const VERSION = "([^"]+)";$/mu)?.[1];
  if (serverVersion !== manifest.version) {
    throw new Error(`plugin.json says ${manifest.version} but server/radar.mjs says ${serverVersion ?? "nothing"}. Keep them the same.`);
  }
  for (const [from, to] of FILES) {
    const dest = resolve(target, to);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(from, dest);
  }
  return FILES.map(([, to]) => to);
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) throw new Error("Pass a new folder for the Scout Radar plugin.");
  const files = buildRadarPlugin(out);
  console.log(`Built the Scout Radar plugin in ${resolve(out)}: ${files.join(", ")}`);
}
