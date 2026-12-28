#!/usr/bin/env bun
// Build one package's dist: a .js and a .d.ts for each source file its tsconfig
// includes. Bun transpiles and writes the declarations, so no build runs tsc.
import { rmSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { enforceBunVersion } from "../packages/cli/bin/bun-preflight.mjs";

enforceBunVersion();

const args = process.argv.slice(2);
if (args.length !== 0 && !(args.length === 2 && args[0] === "-p")) {
  console.error("usage: build-package.mjs [-p tsconfig.json]");
  process.exit(2);
}
const project = args[1] ?? "tsconfig.json";
const packageDir = process.cwd();
const packagesDir = fileURLToPath(new URL("../packages/", import.meta.url));
const config = Bun.JSONC.parse(await Bun.file(join(packageDir, project)).text());
const { rootDir, outDir } = config.compilerOptions ?? {};
const output = resolve(packageDir, outDir ?? "");
// This folder is deleted below: it must be a dist inside one of our packages.
if (!rootDir || relative(packagesDir, output).split(/[\\/]/).slice(1).join("/") !== "dist") {
  console.error(`[build] ${project} must set rootDir, and an outDir of dist inside a package.`);
  process.exit(2);
}

const asGlob = (pattern) => new Bun.Glob(/[*.]/.test(pattern.split("/").at(-1)) ? pattern : `${pattern}/**/*`);
const excluded = (config.exclude ?? []).map(asGlob);
const extensions = new Set([".ts", ".tsx", ...(config.compilerOptions.allowJs ? [".js"] : [])]);
const entries = [...new Set((config.include ?? []).flatMap((pattern) => [...asGlob(pattern).scanSync({ cwd: packageDir })]))]
  .filter((file) => extensions.has(extname(file)) && !file.endsWith(".d.ts") && !excluded.some((glob) => glob.match(file)))
  .sort();
if (entries.length === 0) {
  console.error(`[build] ${project} includes no source files.`);
  process.exit(1);
}

rmSync(output, { recursive: true, force: true });
const { exitCode } = Bun.spawnSync([
  process.execPath, "build", ...entries,
  "--root", rootDir, "--outdir", output,
  "--target", "node", "--packages", "external", "--no-bundle", "--dts",
], { cwd: packageDir, stdout: "ignore", stderr: "inherit" });
if (exitCode !== 0) process.exit(exitCode ?? 1);

// Bun keeps a relative "./x.ts" import as written, and dist only has ./x.js.
if (config.compilerOptions.rewriteRelativeImportExtensions) {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const sourceImports = (code) => transpiler.scanImports(code).map(({ path }) => path).filter((path) => /^\.\.?\/.*\.tsx?$/.test(path));
  for (const file of new Bun.Glob("**/*.js").scanSync({ cwd: output, absolute: true })) {
    const code = await Bun.file(file).text();
    const paths = new Set(sourceImports(code));
    if (paths.size === 0) continue;
    const rewritten = code.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.\.?\/[^"']+)\2/g, (match, before, quote, path) =>
      paths.has(path) ? `${before}${quote}${path.replace(/\.tsx?$/, ".js")}${quote}` : match);
    if (sourceImports(rewritten).length > 0) {
      console.error(`[build] ${relative(packageDir, file)} still imports a .ts file.`);
      process.exit(1);
    }
    await Bun.write(file, rewritten);
  }
}
console.log(`[build] ${relative(packagesDir, packageDir)}: ${entries.length} files`);
