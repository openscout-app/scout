// Bundles the internal v2 packages (@openscout/core, @openscout/mesh, @openscout/adapters)
// into packages/runtime/dist/v2-internal/ with one shared core.js instance and rewrites
// dist/*.js imports so published @openscout/runtime tarballs never depend on unpublished packages.

import { execFile } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");
const distDir = resolve(repoRoot, "packages/runtime/dist");
const outDir = join(distDir, "v2-internal");

const INTERNAL_PACKAGES = [
  { name: "@openscout/core", entry: resolve(repoRoot, "packages/core/src/index.ts"), file: "core.js", externals: ["bun:sqlite"] },
  { name: "@openscout/mesh", entry: resolve(repoRoot, "packages/mesh/src/index.ts"), file: "mesh.js", externals: ["@openscout/core", "bun:sqlite"] },
  { name: "@openscout/adapters", entry: resolve(repoRoot, "packages/adapters/src/index.ts"), file: "adapters.js", externals: ["@openscout/core", "@openscout/agent-sessions", "bun:sqlite"] },
];

mkdirSync(outDir, { recursive: true });

for (const pkg of INTERNAL_PACKAGES) {
  const outfile = join(outDir, pkg.file);
  const args = [
    "build",
    pkg.entry,
    "--target=bun",
    "--format=esm",
    ...pkg.externals.map((ext) => `--external=${ext}`),
    "--outfile",
    outfile,
  ];
  await execFileAsync("bun", args, { maxBuffer: 8 * 1024 * 1024 });
}

function rewriteJsTree(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      rewriteJsTree(full);
      continue;
    }
    if (!entry.endsWith(".js") && !entry.endsWith(".mjs")) continue;
    const original = readFileSync(full, "utf8");
    let updated = original;
    for (const pkg of INTERNAL_PACKAGES) {
      if (!updated.includes(pkg.name)) continue;
      let rel = relative(dirname(full), join(outDir, pkg.file)).replaceAll("\\", "/");
      if (!rel.startsWith(".")) rel = `./${rel}`;
      updated = updated
        .replaceAll(`"${pkg.name}"`, `"${rel}"`)
        .replaceAll(`'${pkg.name}'`, `'${rel}'`);
    }
    if (updated !== original) {
      writeFileSync(full, updated, "utf8");
    }
  }
}

rewriteJsTree(distDir);
