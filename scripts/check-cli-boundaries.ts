import type { Dirent } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const CLI_SRC_ROOT = "packages/cli/src";
export const BASELINE_PATH = "scripts/cli-boundaries-baseline.json";

export type CliBoundaryRule =
  | "workspace_escape"
  | "lib_imports_surface"
  | "mcp_imports_cli"
  | "cli_imports_mcp"
  | "command_imports_command"
  | "hot_path_full_snapshot"
  | "cold_start_heavy_import"
  | "command_process_exit"
  | "bare_service_file"
  | "uncurated_runtime_import"
  | "broker_service_importer";

const CLI_MCP_ALLOWED_FILES = new Set([
  "packages/cli/src/cli/commands/mcp.ts",
  "packages/cli/src/cli/commands/mcp-install.ts",
  "packages/cli/src/cli/commands/mcp-install-wiring.ts",
  "packages/cli/src/cli/commands/channel.ts",
  "packages/cli/src/cli/commands/mesh-bridge.ts",
]);

const HOT_PATH_NO_FULL_SNAPSHOT_FILES = new Set([
  "packages/cli/src/statusline.ts",
  "packages/cli/src/cli/main.ts",
  "packages/cli/src/cli/main-dispatch.ts",
  "packages/cli/src/cli/commands/ask.ts",
  "packages/cli/src/cli/commands/wait.ts",
  "packages/cli/src/cli/commands/statusline.ts",
  "packages/cli/src/lib/core/broker/ask.ts",
  "packages/cli/src/lib/core/broker/ask-inline.ts",
  "packages/cli/src/lib/core/broker/ask-runtime-retry.ts",
  "packages/cli/src/lib/core/broker/direct-fallback.ts",
  "packages/cli/src/lib/core/broker/request-receipt.ts",
]);

const FULL_SNAPSHOT_SYMBOLS = new Set([
  "loadSpineScopedContext",
  "loadSpineLiveSessionContext",
]);

const COLD_START_FILES = new Set([
  "packages/cli/src/statusline.ts",
  "packages/cli/src/cli/main.ts",
  "packages/cli/src/cli/discovery-env.ts",
  "packages/cli/src/cli/extensions/extension-context.ts",
  "packages/cli/src/cli/main-dispatch.ts",
]);

const COLD_START_FORBIDDEN_IMPORTS = new Set([
  "@openscout/runtime",
  "@openscout/runtime/config",
]);

const CURATED_RUNTIME_FACADES = new Set([
  "@openscout/runtime/browser-use",
  "@openscout/runtime/client",
  "@openscout/runtime/daemon",
  "@openscout/runtime/config",
  "@openscout/runtime/setup",
  "@openscout/runtime/harnesses",
  "@openscout/runtime/mesh",
  "@openscout/runtime/pairing-security",
  "@openscout/runtime/routing",
  "@openscout/runtime/storage",
  "@openscout/runtime/extensions",
]);

/**
 * Intentional lightweight runtime leaf subpaths that stay separate from the
 * broad facades above so cold-start entrypoints (main, statusline, node-main)
 * honor bundle closure budgets and mesh callers do not drag X.509 decorator
 * globals onto every `@openscout/runtime/mesh` import.
 */
export const APPROVED_RUNTIME_LEAF_IMPORTS = new Set([
  "@openscout/runtime/instance",
  "@openscout/runtime/local-config",
  "@openscout/runtime/support-paths",
  "@openscout/runtime/claude-statusline",
  "@openscout/runtime/mesh-peer-client",
  "@openscout/runtime/mesh/pinned-https-client",
  "@openscout/runtime/mesh/local-auth",
  // Host inventory reaches the mesh, config and probe code; its identity and process leaves reach nothing.
  "@openscout/runtime/host-inventory",
  "@openscout/runtime/host-inventory/app-identity",
  "@openscout/runtime/host-inventory/process-table",
]);

const BROKER_SERVICE_TARGETS = new Set([
  "packages/cli/src/lib/core/broker/service.ts",
  "packages/cli/src/lib/core/broker/service.js",
  "packages/cli/src/lib/core/broker/service",
]);

export interface CliBoundaryHit {
  readonly file: string;
  readonly line: number;
  readonly rule: CliBoundaryRule;
  readonly detail: string;
}

export interface CliBoundariesBaseline {
  readonly schemaVersion: 1;
  readonly description: string;
  readonly totalHits: number;
  readonly rules: Readonly<Record<CliBoundaryRule, Readonly<Record<string, number>>>>;
}

export interface CliBoundariesScanResult {
  readonly scannedFiles: number;
  readonly totalHits: number;
  readonly countsByRule: Readonly<Record<CliBoundaryRule, Readonly<Record<string, number>>>>;
  readonly hits: readonly CliBoundaryHit[];
}

export interface CliBoundariesEvaluation {
  readonly passed: boolean;
  readonly violations: readonly string[];
  readonly ratchetReductions: readonly string[];
  readonly remainingHits: number;
  readonly baselineHits: number;
}

const ALL_RULES: readonly CliBoundaryRule[] = [
  "workspace_escape",
  "lib_imports_surface",
  "mcp_imports_cli",
  "cli_imports_mcp",
  "command_imports_command",
  "hot_path_full_snapshot",
  "cold_start_heavy_import",
  "command_process_exit",
  "bare_service_file",
  "uncurated_runtime_import",
  "broker_service_importer",
];

function normalizePath(p: string): string {
  return p.split(/[\\/]+/u).filter(Boolean).join("/");
}

export function isExcludedCliBoundaryPath(relPath: string): boolean {
  const normalized = normalizePath(relPath);
  if (/\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/u.test(normalized)) return true;
  if (normalized.includes("/test-helpers/") || normalized.includes("/__tests__/") || normalized.includes("/fixtures/") || normalized.includes("/test-fixtures/")) {
    return true;
  }
  return false;
}

function resolveRelativeTarget(relFile: string, specifier: string): string {
  const absFake = resolve("/", relFile);
  const resolved = resolve(dirname(absFake), specifier);
  return normalizePath(resolved.replace(/^\/+/u, ""));
}

function lineNumberFor(tree: ts.SourceFile, node: ts.Node): number {
  return tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
}

function isTypeOnlyImportDeclaration(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.length > 0 && node.exportClause.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

export function scanCliFileBoundaries(relPath: string, source: string): CliBoundaryHit[] {
  const normalized = normalizePath(relPath);
  const hits: CliBoundaryHit[] = [];

  if (basename(normalized) === "service.ts") {
    hits.push({ file: normalized, line: 1, rule: "bare_service_file", detail: "bare service.ts filename" });
  }

  const tree = ts.createSourceFile(normalized, source, ts.ScriptTarget.Latest, true);
  const isLib = normalized.startsWith("packages/cli/src/lib/");
  const isMcp = normalized.startsWith("packages/cli/src/mcp/");
  const isCli = normalized.startsWith("packages/cli/src/cli/");
  const isCommand = normalized.startsWith("packages/cli/src/cli/commands/") && normalized !== "packages/cli/src/cli/commands/index.ts";
  const isHotPath = HOT_PATH_NO_FULL_SNAPSHOT_FILES.has(normalized);
  const isColdStart = COLD_START_FILES.has(normalized);

  const checkSpecifier = (specifier: string, node: ts.Node, isDynamic: boolean, isTypeOnly: boolean): void => {
    const line = lineNumberFor(tree, node);
    if (!isDynamic && isColdStart && COLD_START_FORBIDDEN_IMPORTS.has(specifier)) {
      hits.push({ file: normalized, line, rule: "cold_start_heavy_import", detail: specifier });
    }
    if (
      (specifier === "@openscout/runtime" || specifier.startsWith("@openscout/runtime/"))
      && !CURATED_RUNTIME_FACADES.has(specifier)
      && !APPROVED_RUNTIME_LEAF_IMPORTS.has(specifier)
    ) {
      hits.push({ file: normalized, line, rule: "uncurated_runtime_import", detail: specifier });
    }
    if (!specifier.startsWith(".")) return;

    const target = resolveRelativeTarget(normalized, specifier);
    if (!target.startsWith("packages/cli/")) {
      hits.push({ file: normalized, line, rule: "workspace_escape", detail: `${specifier} -> ${target}` });
      return;
    }

    if (isLib && (target.startsWith("packages/cli/src/cli/") || target.startsWith("packages/cli/src/mcp/"))) {
      hits.push({ file: normalized, line, rule: "lib_imports_surface", detail: specifier });
    }
    if (isMcp && target.startsWith("packages/cli/src/cli/")) {
      hits.push({ file: normalized, line, rule: "mcp_imports_cli", detail: specifier });
    }
    if (isCli && !CLI_MCP_ALLOWED_FILES.has(normalized) && target.startsWith("packages/cli/src/mcp/")) {
      hits.push({ file: normalized, line, rule: "cli_imports_mcp", detail: specifier });
    }
    if (isCommand && target.startsWith("packages/cli/src/cli/commands/")) {
      hits.push({ file: normalized, line, rule: "command_imports_command", detail: specifier });
    }
    if (!isTypeOnly && normalized !== "packages/cli/src/lib/core/broker/service.ts" && BROKER_SERVICE_TARGETS.has(target)) {
      hits.push({ file: normalized, line, rule: "broker_service_importer", detail: specifier });
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node.moduleSpecifier.text, node.moduleSpecifier, false, isTypeOnlyImportDeclaration(node));
      if (isHotPath && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const el of node.importClause.namedBindings.elements) {
          const importedName = el.propertyName?.text ?? el.name.text;
          if (FULL_SNAPSHOT_SYMBOLS.has(importedName)) {
            hits.push({
              file: normalized,
              line: lineNumberFor(tree, el),
              rule: "hot_path_full_snapshot",
              detail: importedName,
            });
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node.moduleSpecifier.text, node.moduleSpecifier, false, isTypeOnlyExportDeclaration(node));
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0]
      && ts.isStringLiteral(node.arguments[0])
    ) {
      checkSpecifier(node.arguments[0].text, node.arguments[0], true, false);
    } else if (
      isCommand
      && ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === "process"
      && node.expression.name.text === "exit"
    ) {
      hits.push({
        file: normalized,
        line: lineNumberFor(tree, node),
        rule: "command_process_exit",
        detail: "process.exit()",
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(tree);
  return hits;
}

async function walkTypeScriptFiles(directory: string, out: string[] = []): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "build") continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkTypeScriptFiles(full, out);
    } else if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/u.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export async function scanCliBoundaries(root: string): Promise<CliBoundariesScanResult> {
  const files = await walkTypeScriptFiles(join(root, CLI_SRC_ROOT));
  const hits: CliBoundaryHit[] = [];
  const counts = Object.fromEntries(ALL_RULES.map((rule) => [rule, new Map<string, number>()])) as Record<
    CliBoundaryRule,
    Map<string, number>
  >;
  let scannedFiles = 0;

  for (const file of files) {
    const rel = normalizePath(relative(root, file));
    if (isExcludedCliBoundaryPath(rel)) continue;
    scannedFiles += 1;
    const source = await readFile(file, "utf8");
    const fileHits = scanCliFileBoundaries(rel, source);
    for (const hit of fileHits) {
      hits.push(hit);
      const map = counts[hit.rule];
      map.set(hit.file, (map.get(hit.file) ?? 0) + 1);
    }
  }

  const countsByRule = {} as Record<CliBoundaryRule, Record<string, number>>;
  for (const rule of ALL_RULES) {
    const sorted: Record<string, number> = {};
    for (const file of [...counts[rule].keys()].sort((a, b) => a.localeCompare(b))) {
      sorted[file] = counts[rule].get(file)!;
    }
    countsByRule[rule] = sorted;
  }

  return { scannedFiles, totalHits: hits.length, countsByRule, hits };
}

export function evaluateCliBoundaries(
  scan: CliBoundariesScanResult,
  baseline: CliBoundariesBaseline,
): CliBoundariesEvaluation {
  const violations: string[] = [];
  const ratchetReductions: string[] = [];

  for (const rule of ALL_RULES) {
    const current = scan.countsByRule[rule] ?? {};
    const allowedMap = baseline.rules[rule] ?? {};
    for (const [file, count] of Object.entries(current)) {
      const allowed = allowedMap[file] ?? 0;
      if (count > allowed) {
        if (allowed === 0) {
          violations.push(`[${rule}] ${file}: introduced ${count} violation(s) (baseline: 0)`);
        } else {
          violations.push(`[${rule}] ${file}: increased from ${allowed} to ${count}`);
        }
      } else if (count < allowed) {
        ratchetReductions.push(`[${rule}] ${file}: reduced ${allowed} -> ${count}`);
      }
    }
    for (const [file, allowed] of Object.entries(allowedMap)) {
      if (allowed > 0 && !(file in current)) {
        ratchetReductions.push(`[${rule}] ${file}: burned down to 0 (was ${allowed})`);
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    ratchetReductions,
    remainingHits: scan.totalHits,
    baselineHits: baseline.totalHits,
  };
}

export function buildCliBoundariesBaseline(scan: CliBoundariesScanResult): CliBoundariesBaseline {
  return {
    schemaVersion: 1,
    description:
      "Shrink-only boundary ratchet for packages/cli/src (workspace escapes, layer inversions, sibling command edges, hot-path O(N) scans, cold-start heavy imports, command process.exit, bare service.ts files, uncurated @openscout/runtime imports, and broker/service.ts value fan-in). Counts may only decrease toward 0.",
    totalHits: scan.totalHits,
    rules: scan.countsByRule,
  };
}

export function validateBaselineUpdate(
  scan: CliBoundariesScanResult,
  existing: CliBoundariesBaseline | null,
  options: { allowIncrease?: boolean } = {},
): { ok: true; next: CliBoundariesBaseline } | { ok: false; violations: string[] } {
  if (existing && !options.allowIncrease) {
    const evaluation = evaluateCliBoundaries(scan, existing);
    if (!evaluation.passed) {
      return { ok: false, violations: evaluation.violations };
    }
  }
  return { ok: true, next: buildCliBoundariesBaseline(scan) };
}

async function main(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = new Set(process.argv.slice(2));
  const updateBaseline = args.has("--update-baseline");
  const allowIncrease = args.has("--allow-increase");
  const asJson = args.has("--json");

  const scan = await scanCliBoundaries(root);
  const baselineFile = join(root, BASELINE_PATH);

  if (updateBaseline) {
    let existing: CliBoundariesBaseline | null = null;
    try {
      existing = JSON.parse(await readFile(baselineFile, "utf8")) as CliBoundariesBaseline;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
      existing = null;
    }
    const result = validateBaselineUpdate(scan, existing, { allowIncrease });
    if (!result.ok) {
      console.error("Refusing to update baseline: --update-baseline is shrink-only and detected new or increased violations:");
      for (const violation of result.violations) {
        console.error(`  - ${violation}`);
      }
      console.error("Fix the violations first (or pass --allow-increase only for an explicit file move/consolidation that does not raise total debt).");
      process.exit(1);
    }
    await writeFile(baselineFile, `${JSON.stringify(result.next, null, 2)}\n`, "utf8");
    console.log(`Updated ${BASELINE_PATH}: ${result.next.totalHits} legacy hits across ${scan.scannedFiles} CLI production files.`);
    return;
  }

  let baseline: CliBoundariesBaseline;
  try {
    baseline = JSON.parse(await readFile(baselineFile, "utf8")) as CliBoundariesBaseline;
  } catch (error) {
    console.error(`Failed to read ${BASELINE_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const evaluation = evaluateCliBoundaries(scan, baseline);

  if (asJson) {
    console.log(JSON.stringify({ scan: { scannedFiles: scan.scannedFiles, totalHits: scan.totalHits }, evaluation }, null, 2));
    if (!evaluation.passed) process.exit(1);
    return;
  }

  if (!evaluation.passed) {
    console.error("CLI boundary check failed (new or increased violations):");
    for (const violation of evaluation.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  console.log(
    `CLI boundaries passed (0 new violations; remaining legacy ratchet: ${evaluation.remainingHits} hits vs baseline ${evaluation.baselineHits} across ${scan.scannedFiles} files).`,
  );
  if (evaluation.ratchetReductions.length > 0) {
    console.log(
      `Ratchet improvements detected (${evaluation.ratchetReductions.length} entries below baseline — run \`bun scripts/check-cli-boundaries.ts --update-baseline\` to lock in gains).`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
