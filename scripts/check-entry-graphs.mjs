#!/usr/bin/env node
// Entry-point cost contracts.
//
// Loading a package entry loads every file its value imports reach. Each entry
// below has a budget for that count, and a list of files it must never reach.
// Type-only imports and exports are erased, so they do not count. Neither do
// `node:` and third-party packages, or `import()`, which loads on demand.
//
//   node scripts/check-entry-graphs.mjs          check the contracts
//   node scripts/check-entry-graphs.mjs --list   also print each measured count
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const RUNTIME = "packages/runtime/src";
const RUNTIME_ROOT = `${RUNTIME}/index.ts`;
const DAEMON = `${RUNTIME}/broker-daemon.ts`;
const ROUTER = `${RUNTIME}/broker-http-router.ts`;
const STORE = `${RUNTIME}/sqlite-store.ts`;
const LOCAL_AGENTS = `${RUNTIME}/local-agents.ts`;

/**
 * `maxFiles` includes the entry itself. Lower it when a graph shrinks. Raise it
 * only when the entry is meant to load more. `forbid` matches path substrings;
 * `allow` lists exact files that are exempt from `forbid`.
 *
 * @type {{ entry: string, maxFiles: number, forbid: string[], allow?: string[] }[]}
 */
export const ENTRY_BUDGETS = [
  { entry: "packages/protocol/src/index.ts", maxFiles: 157, forbid: ["packages/runtime/", "packages/cli/", "packages/pairing/"] },
  { entry: "packages/client/src/index.ts", maxFiles: 5, forbid: [DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  // History loads the four pure prompt readers for Pi, OpenCode, Grok and
  // Antigravity. Client and harnesses also expose the tail reader, which
  // uses assistant-text and OpenCode's greeting reader.
  { entry: `${RUNTIME}/facades/client.ts`, maxFiles: 343, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  { entry: `${RUNTIME}/facades/config.ts`, maxFiles: 184, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  { entry: `${RUNTIME}/facades/daemon.ts`, maxFiles: 230, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  { entry: `${RUNTIME}/facades/extensions.ts`, maxFiles: 14, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  // This facade re-exports local-agents.ts.
  { entry: `${RUNTIME}/facades/harnesses.ts`, maxFiles: 491, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE] },
  { entry: `${RUNTIME}/facades/mesh.ts`, maxFiles: 236, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  { entry: `${RUNTIME}/facades/routing.ts`, maxFiles: 206, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  { entry: `${RUNTIME}/facades/setup.ts`, maxFiles: 340, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
  { entry: `${RUNTIME}/facades/storage.ts`, maxFiles: 316, forbid: [RUNTIME_ROOT, DAEMON, ROUTER, STORE, LOCAL_AGENTS] },
];

/** `export * from` statements in the runtime root. The count may only go down. */
export const WILDCARD_RATCHET = { file: RUNTIME_ROOT, cap: 137 };

/** Every file here is an entry and needs a budget. */
const FACADE_DIR = `${RUNTIME}/facades`;

const parse = (file, source) => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);

const onlyTypes = (named) => named.elements.length > 0 && named.elements.every((element) => element.isTypeOnly);

function loadsAtRuntime(statement) {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (!clause) return true;
    if (clause.isTypeOnly) return false;
    return Boolean(clause.name) || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings) || !onlyTypes(clause.namedBindings);
  }
  if (ts.isExportDeclaration(statement)) {
    if (!statement.moduleSpecifier || statement.isTypeOnly) return false;
    return !statement.exportClause || !ts.isNamedExports(statement.exportClause) || !onlyTypes(statement.exportClause);
  }
  return false;
}

/** Specifiers that `source` loads when it is imported. */
export function valueSpecifiers(source, file = "source.ts") {
  return parse(file, source).statements.filter(loadsAtRuntime).map((statement) => statement.moduleSpecifier.text);
}

export function countWildcardExports(source, file = "source.ts") {
  return parse(file, source).statements.filter((statement) => (
    ts.isExportDeclaration(statement) && !statement.isTypeOnly && !statement.exportClause
  )).length;
}

const isFile = (path) => existsSync(path) && statSync(path).isFile();

/** Workspace package name to its directory and manifest. */
function workspacePackages(root) {
  const packages = new Map();
  for (const entry of readdirSync(join(root, "packages"), { withFileTypes: true })) {
    const manifest = join(root, "packages", entry.name, "package.json");
    if (!entry.isDirectory() || !isFile(manifest)) continue;
    const parsed = JSON.parse(readFileSync(manifest, "utf8"));
    packages.set(parsed.name, { dir: join(root, "packages", entry.name), exports: parsed.exports });
  }
  return packages;
}

function exportTarget(target) {
  if (typeof target === "string") return target;
  return target?.bun ?? target?.import ?? target?.default;
}

function sourceFile(base) {
  const stem = base.replace(/\.([cm]?)jsx?$/, "");
  return [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`, join(base, "index.ts")].find(isFile);
}

/** Absolute source path, or undefined for a package outside the workspace. */
function resolveSpecifier(from, specifier, packages) {
  let base;
  if (specifier.startsWith(".")) {
    base = resolve(dirname(from), specifier);
  } else {
    const [scope, name, ...rest] = specifier.split("/");
    const pkg = packages.get(`${scope}/${name}`);
    if (!pkg) return undefined;
    const subpath = rest.length ? `./${rest.join("/")}` : ".";
    const target = exportTarget(pkg.exports?.[subpath]);
    base = target
      ? join(pkg.dir, target.replace(/^\.\/dist\//, "./src/"))
      : join(pkg.dir, "src", rest.length ? rest.join("/") : "index.ts");
  }
  const found = sourceFile(base);
  if (!found) throw new Error(`${from}: cannot resolve ${specifier}`);
  return found;
}

/** Reads and resolves each file once, however many entries reach it. */
export function createGraph(root) {
  const packages = workspacePackages(root);
  const edges = new Map();
  const toPath = (file) => relative(root, file).replaceAll("\\", "/");
  const importsOf = (path) => {
    let found = edges.get(path);
    if (!found) {
      const file = join(root, path);
      found = /\.[cm]?[jt]sx?$/.test(path)
        ? valueSpecifiers(readFileSync(file, "utf8"), file)
          .map((specifier) => resolveSpecifier(file, specifier, packages))
          .filter(Boolean)
          .map(toPath)
        : [];
      edges.set(path, found);
    }
    return found;
  };
  /** Reached file to the file that first imported it. Breadth first, so chains are shortest. */
  return function reach(entry) {
    const parents = new Map([[entry, undefined]]);
    for (const path of parents.keys()) {
      for (const target of importsOf(path)) if (!parents.has(target)) parents.set(target, path);
    }
    return parents;
  };
}

function chainTo(parents, path) {
  const chain = [];
  for (let at = path; at; at = parents.get(at)) chain.unshift(at);
  return chain.join(" -> ");
}

export function checkEntries(root, budgets) {
  const reach = createGraph(root);
  const failures = [];
  const measured = budgets.map(({ entry, maxFiles, forbid, allow = [] }) => {
    const parents = reach(entry);
    if (parents.size > maxFiles) {
      failures.push(`${entry}: loads ${parents.size} files, over its budget of ${maxFiles}. Use \`import type\`, import a narrower module, or raise maxFiles if the entry is meant to load more.`);
    }
    for (const path of parents.keys()) {
      const rule = forbid.find((part) => path.includes(part));
      if (rule && !allow.includes(path)) failures.push(`${entry}: reaches forbidden ${rule}: ${chainTo(parents, path)}`);
    }
    return { entry, files: parents.size, maxFiles, reached: [...parents.keys()] };
  });
  return { failures, measured };
}

export function checkWildcardRatchet(count, { file, cap }) {
  if (count > cap) return [`${file}: ${count} \`export *\` statements, over the cap of ${cap}. Export the names, or use a facade or subpath.`];
  if (count < cap) return [`${file}: ${count} \`export *\` statements, below the cap of ${cap}. Lower WILDCARD_RATCHET.cap to ${count} in this commit.`];
  return [];
}

export function unbudgetedFacades(root, budgets) {
  const known = new Set(budgets.map(({ entry }) => entry));
  return readdirSync(join(root, FACADE_DIR))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .map((name) => `${FACADE_DIR}/${name}`)
    .filter((path) => !known.has(path))
    .map((path) => `${path}: has no budget. Add it to ENTRY_BUDGETS.`);
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { failures, measured } = checkEntries(root, ENTRY_BUDGETS);
  const wildcards = countWildcardExports(readFileSync(join(root, WILDCARD_RATCHET.file), "utf8"));
  failures.push(...unbudgetedFacades(root, ENTRY_BUDGETS), ...checkWildcardRatchet(wildcards, WILDCARD_RATCHET));

  for (const { entry, files, maxFiles } of measured) {
    if (process.argv.includes("--list")) console.log(`${String(files).padStart(5)} / ${maxFiles}  ${entry}`);
    else if (files < maxFiles) console.log(`${entry} loads ${files} files, below its budget of ${maxFiles}. Lower maxFiles to keep the gain.`);
  }
  if (failures.length) {
    console.error("Entry graph check failed:");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(`Entry graphs passed (${measured.length} entries, ${wildcards} runtime root wildcard exports).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
