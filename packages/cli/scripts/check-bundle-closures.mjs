import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import ts from "typescript";

const COMMAND_DISPATCH = [/^chunk-main-/, /^chunk-main-dispatch-/];

export const DEFAULT_CLOSURE_BUDGETS = [
  { id: "main-entry", entry: "main.mjs", maxBytes: 32 * 1024 },
  { id: "cli-main", entry: "main.mjs", dynamicMatch: /^chunk-main-/, maxBytes: 170 * 1024 },
  { id: "cli-main-dispatch", entry: "main.mjs", dynamicChain: COMMAND_DISPATCH, maxBytes: 210 * 1024 },
  { id: "who-read", entry: "main.mjs", dynamicChain: [...COMMAND_DISPATCH, /^chunk-who-/, /^chunk-directory-/], maxBytes: 490 * 1024 },
  { id: "hosts-read", entry: "main.mjs", dynamicChain: [...COMMAND_DISPATCH, /^chunk-hosts-/, /^chunk-overview-/], maxBytes: 420 * 1024 },
  { id: "mcp-bridge", entry: "main.mjs", dynamicChain: [...COMMAND_DISPATCH, /^chunk-mcp-/, /^chunk-launch-/, /^chunk-stdio-http-bridge-/], maxBytes: 150 * 1024 },
  { id: "mcp-server", entry: "main.mjs", dynamicChain: [...COMMAND_DISPATCH, /^chunk-mcp-/, /^chunk-launch-/, /^chunk-scout-mcp-/], maxBytes: 1400 * 1024 },
  { id: "statusline-entry", entry: "statusline.mjs", maxBytes: 45 * 1024 },
  { id: "statusline-total", entry: "statusline.mjs", includeDynamicMatch: /^chunk-statusline-/, maxBytes: 95 * 1024 },
  { id: "chat-entry", entry: "chat.mjs", maxBytes: 60 * 1024 },
  { id: "node-main-entry", entry: "node/main.mjs", maxBytes: 60 * 1024 },
  { id: "node-onboarding", entry: "node/main.mjs", dynamicMatch: /^chunk-node-onboarding-/, maxBytes: 420 * 1024 },
];

export function parseRelativeEdges(filePath) {
  const src = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true);
  const statics = new Set();
  const dynamics = new Set();

  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (spec.startsWith(".")) {
        const target = resolve(dirname(filePath), spec);
        if (existsSync(target)) statics.add(target);
      }
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0]
      && ts.isStringLiteral(node.arguments[0])
    ) {
      const spec = node.arguments[0].text;
      if (spec.startsWith(".")) {
        const target = resolve(dirname(filePath), spec);
        if (existsSync(target)) dynamics.add(target);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { statics: [...statics], dynamics: [...dynamics] };
}

export function measureStaticClosure(roots) {
  const visited = new Map();
  const stack = Array.isArray(roots) ? [...roots] : [roots];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || visited.has(current) || !existsSync(current)) continue;
    visited.set(current, statSync(current).size);
    for (const next of parseRelativeEdges(current).statics) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  let totalBytes = 0;
  for (const size of visited.values()) totalBytes += size;
  return { chunks: visited.size, totalBytes, files: visited };
}

function resolveBudgetRoots(distDir, spec) {
  const entryPath = resolve(distDir, spec.entry);
  if (!existsSync(entryPath)) {
    throw new Error(`Missing bundle entry for closure check: ${spec.entry}`);
  }
  if (spec.dynamicChain) {
    let current = entryPath;
    for (const pattern of spec.dynamicChain) {
      const match = parseRelativeEdges(current).dynamics.find((p) => pattern.test(basename(p)));
      if (!match) {
        throw new Error(`Could not find dynamic chunk matching ${pattern} from ${relative(distDir, current)} for budget "${spec.id}"`);
      }
      current = match;
    }
    return [current];
  }
  if (spec.dynamicMatch) {
    const match = parseRelativeEdges(entryPath).dynamics.find((p) => spec.dynamicMatch.test(basename(p)));
    if (!match) {
      throw new Error(`Could not find dynamic chunk matching ${spec.dynamicMatch} from ${spec.entry} for budget "${spec.id}"`);
    }
    return [match];
  }
  if (spec.includeDynamicMatch) {
    const match = parseRelativeEdges(entryPath).dynamics.find((p) => spec.includeDynamicMatch.test(basename(p)));
    if (!match) {
      throw new Error(`Could not find dynamic chunk matching ${spec.includeDynamicMatch} from ${spec.entry} for budget "${spec.id}"`);
    }
    return [entryPath, match];
  }
  return [entryPath];
}

export function checkBundleClosures(distDir, budgets = DEFAULT_CLOSURE_BUDGETS) {
  const results = [];
  const failures = [];

  for (const spec of budgets) {
    const roots = resolveBudgetRoots(distDir, spec);
    const measured = measureStaticClosure(roots);
    const ok = measured.totalBytes <= spec.maxBytes;
    const entry = {
      id: spec.id,
      chunks: measured.chunks,
      totalBytes: measured.totalBytes,
      maxBytes: spec.maxBytes,
      ok,
    };
    results.push(entry);
    if (!ok) {
      const top = [...measured.files.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([file, size]) => `${relative(distDir, file)} (${(size / 1024).toFixed(1)} KB)`)
        .join(", ");
      failures.push(
        `${spec.id}: ${(measured.totalBytes / 1024).toFixed(1)} KB (${measured.chunks} chunks) exceeds budget ${(spec.maxBytes / 1024).toFixed(1)} KB — largest: ${top}`,
      );
    }
  }

  return { ok: failures.length === 0, results, failures };
}
