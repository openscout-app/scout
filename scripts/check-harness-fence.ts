import type { Dirent } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const SCAN_ROOTS = ["packages/protocol/src", "packages/runtime/src"] as const;

/**
 * Directories legitimately implementing harness adapters or transcript tailing
 * outside the core fence boundary.
 */
export const EXCLUDED_PREFIXES = [
  "packages/runtime/src/harness-adapter/",
  "packages/runtime/src/tail/",
] as const;

export const BASELINE_PATH = "scripts/harness-fence-baseline.json";

const HARNESS_LITERAL_PATTERN =
  /^(?:claude|claude-code|claude_code|codex|codex-app-server|codex_app_server|kimi|kimi-acp|kimi_acp|grok|grok-acp|grok_acp|opencode|opencode-acp|opencode_acp|cursor|cursor-acp|cursor_acp|devin|devin-acp|devin_acp|antigravity|antigravity-acp|antigravity_acp|agy|pi-rpc|pi_rpc)$/iu;

const MODEL_LITERAL_PATTERN =
  /^(?:claude-(?:opus|sonnet|haiku|3|4|5)[a-z0-9._-]*|gpt-(?:4|5|6|o)[a-z0-9._-]*|o[134](?:-mini|-pro|-preview)?|gemini-[a-z0-9._-]+|grok-[a-z0-9._-]+|kimi-[a-z0-9._-]+|deepseek-[a-z0-9._-]+)$/iu;

const PROVIDER_PREFIX_PATTERN = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)*\/([^/\s]+)$/iu;

export interface HarnessFenceHit {
  readonly file: string;
  readonly line: number;
  readonly literal: string;
  readonly category: "harness" | "model";
}

export interface HarnessFenceBaseline {
  readonly schemaVersion: 1;
  readonly description: string;
  readonly totalFiles: number;
  readonly totalHits: number;
  readonly files: Readonly<Record<string, number>>;
}

export interface HarnessFenceScanResult {
  readonly scannedFiles: number;
  readonly totalHits: number;
  readonly filesWithHits: Readonly<Record<string, number>>;
  readonly hits: readonly HarnessFenceHit[];
}

export interface HarnessFenceEvaluation {
  readonly passed: boolean;
  readonly violations: readonly string[];
  readonly ratchetReductions: readonly string[];
  readonly remainingFiles: number;
  readonly remainingHits: number;
  readonly baselineFiles: number;
  readonly baselineHits: number;
}

function normalizePath(path: string): string {
  return path.split(/[\\/]+/u).filter(Boolean).join("/");
}

export function isExcludedFencePath(relPath: string): boolean {
  const normalized = normalizePath(relPath);
  if (EXCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  if (/\.(?:test|spec)\.(?:ts|tsx)$/u.test(normalized)) {
    return true;
  }
  if (normalized.includes("/test-helpers/") || normalized.includes("/__tests__/")) {
    return true;
  }
  return false;
}

export function classifyHarnessOrModelLiteral(text: string): "harness" | "model" | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (HARNESS_LITERAL_PATTERN.test(trimmed)) return "harness";
  if (MODEL_LITERAL_PATTERN.test(trimmed)) return "model";
  const providerMatch = PROVIDER_PREFIX_PATTERN.exec(trimmed);
  if (providerMatch?.[1] && MODEL_LITERAL_PATTERN.test(providerMatch[1])) {
    return "model";
  }
  return null;
}

function isModuleSpecifier(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isImportDeclaration(parent) && parent.moduleSpecifier === node) return true;
  if (ts.isExportDeclaration(parent) && parent.moduleSpecifier === node) return true;
  if (ts.isExternalModuleReference(parent) && parent.expression === node) return true;
  if (
    ts.isCallExpression(parent)
    && parent.expression.kind === ts.SyntaxKind.ImportKeyword
    && parent.arguments[0] === node
  ) {
    return true;
  }
  return false;
}

/**
 * Scan a single TypeScript source file via AST for hardcoded harness or model string literals.
 */
export function scanSourceForHarnessLiterals(relPath: string, source: string): HarnessFenceHit[] {
  const tree = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true);
  const hits: HarnessFenceHit[] = [];

  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && !isModuleSpecifier(node)) {
      const category = classifyHarnessOrModelLiteral(node.text);
      if (category) {
        const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
        hits.push({
          file: relPath,
          line: line + 1,
          literal: node.text,
          category,
        });
      }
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
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "build") {
      continue;
    }
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkTypeScriptFiles(fullPath, out);
    } else if (entry.isFile() && /\.(?:ts|tsx)$/u.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

export async function scanHarnessFence(root: string): Promise<HarnessFenceScanResult> {
  const allFiles = (
    await Promise.all(SCAN_ROOTS.map((relRoot) => walkTypeScriptFiles(join(root, relRoot))))
  ).flat();

  const hits: HarnessFenceHit[] = [];
  const counts = new Map<string, number>();
  let scannedFiles = 0;

  for (const file of allFiles) {
    const rel = normalizePath(relative(root, file));
    if (isExcludedFencePath(rel)) continue;
    scannedFiles += 1;
    const source = await readFile(file, "utf8");
    const fileHits = scanSourceForHarnessLiterals(rel, source);
    if (fileHits.length > 0) {
      counts.set(rel, fileHits.length);
      hits.push(...fileHits);
    }
  }

  const filesWithHits: Record<string, number> = {};
  for (const file of [...counts.keys()].sort((a, b) => a.localeCompare(b))) {
    filesWithHits[file] = counts.get(file)!;
  }

  return {
    scannedFiles,
    totalHits: hits.length,
    filesWithHits,
    hits,
  };
}

export function evaluateHarnessFence(
  scan: HarnessFenceScanResult,
  baseline: HarnessFenceBaseline,
): HarnessFenceEvaluation {
  const violations: string[] = [];
  const ratchetReductions: string[] = [];

  for (const [file, count] of Object.entries(scan.filesWithHits)) {
    const allowed = baseline.files[file] ?? 0;
    if (count > allowed) {
      if (allowed === 0) {
        violations.push(`${file}: introduced ${count} hardcoded harness/model literal(s) in core (baseline: 0)`);
      } else {
        violations.push(`${file}: harness/model literals increased from ${allowed} to ${count}`);
      }
    } else if (count < allowed) {
      ratchetReductions.push(`${file}: reduced from ${allowed} to ${count}`);
    }
  }

  for (const [file, allowed] of Object.entries(baseline.files)) {
    if (allowed > 0 && !(file in scan.filesWithHits)) {
      ratchetReductions.push(`${file}: burned down to 0 (was ${allowed})`);
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    ratchetReductions,
    remainingFiles: Object.keys(scan.filesWithHits).length,
    remainingHits: scan.totalHits,
    baselineFiles: Object.keys(baseline.files).length,
    baselineHits: baseline.totalHits,
  };
}

export function buildBaselineObject(scan: HarnessFenceScanResult): HarnessFenceBaseline {
  return {
    schemaVersion: 1,
    description:
      "Ratchet baseline of legacy hardcoded harness/model literals in packages/protocol/src and packages/runtime/src (excluding harness-adapter/, tail/, and tests). Counts may only decrease toward 0.",
    totalFiles: Object.keys(scan.filesWithHits).length,
    totalHits: scan.totalHits,
    files: scan.filesWithHits,
  };
}

async function main(): Promise<void> {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = new Set(process.argv.slice(2));
  const updateBaseline = args.has("--update-baseline");
  const asJson = args.has("--json");

  const scan = await scanHarnessFence(root);
  const baselineFile = join(root, BASELINE_PATH);

  if (updateBaseline) {
    const next = buildBaselineObject(scan);
    await writeFile(baselineFile, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    console.log(
      `Updated ${BASELINE_PATH}: ${next.totalHits} legacy hits across ${next.totalFiles} files (scanned ${scan.scannedFiles} core files).`,
    );
    return;
  }

  let baseline: HarnessFenceBaseline;
  try {
    baseline = JSON.parse(await readFile(baselineFile, "utf8")) as HarnessFenceBaseline;
  } catch (error) {
    console.error(`Failed to read ${BASELINE_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  const evaluation = evaluateHarnessFence(scan, baseline);

  if (asJson) {
    console.log(JSON.stringify({ scan: { scannedFiles: scan.scannedFiles, totalHits: scan.totalHits }, evaluation }, null, 2));
    if (!evaluation.passed) process.exit(1);
    return;
  }

  if (!evaluation.passed) {
    console.error("Harness fence check failed (new or increased hardcoded harness/model literals in core):");
    for (const violation of evaluation.violations) {
      console.error(`  - ${violation}`);
    }
    console.error(
      "Move harness-specific logic behind packages/runtime/src/harness-adapter/ or packages/agent-sessions/src/adapters/.",
    );
    process.exit(1);
  }

  console.log(
    `Harness fence passed (0 new leaks; remaining legacy ratchet: ${evaluation.remainingHits} hits across ${evaluation.remainingFiles} files; baseline: ${evaluation.baselineHits}/${evaluation.baselineFiles}; scanned ${scan.scannedFiles} core files).`,
  );
  if (evaluation.ratchetReductions.length > 0) {
    console.log(
      `Ratchet improvements detected (${evaluation.ratchetReductions.length} files below baseline — run \`bun scripts/check-harness-fence.ts --update-baseline\` to lock in gains).`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
