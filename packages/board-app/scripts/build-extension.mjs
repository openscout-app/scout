#!/usr/bin/env node
/**
 * Build an installable `scout extensions` artifact for Vercel Board:
 *   packages/board-app/dist/extension/
 *     extension.json
 *     bin/vercel-board
 *     board-app.mjs
 *     board-view.html
 *     vercel-board-worker.mjs
 *     chunk-vb-*.mjs
 *
 * Install locally via:
 *   scout extensions install vercel-board packages/board-app/dist/extension
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const boardAppDir = resolve(scriptDir, "..");
const repoRoot = resolve(boardAppDir, "../..");
const outDir = resolve(boardAppDir, "dist", "extension");
const stageDir = resolve(boardAppDir, "dist", `.ext-stage-${process.pid}`);
const pkg = JSON.parse(readFileSync(resolve(boardAppDir, "package.json"), "utf8"));

await import("../build.mjs");

rmSync(outDir, { recursive: true, force: true });
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(resolve(outDir, "bin"), { recursive: true });
mkdirSync(stageDir, { recursive: true });

try {
  const entries = [
    ["board-app.ts", `export * from ${JSON.stringify(resolve(boardAppDir, "lib/app-server.mjs"))};\n`],
    ["vercel-board-worker.ts", `export * from ${JSON.stringify(resolve(repoRoot, "packages/vercel-board-worker/src/worker.mjs"))};\n`],
    ["mcp-server.ts", `export * from ${JSON.stringify(resolve(boardAppDir, "server.mjs"))};\n`],
  ];
  const entryPaths = [];
  for (const [name, src] of entries) {
    const file = resolve(stageDir, name);
    writeFileSync(file, src, "utf8");
    entryPaths.push(file);
  }

  const built = spawnSync(
    "bun",
    [
      "build",
      ...entryPaths,
      "--root",
      stageDir,
      "--target=node",
      "--format=esm",
      "--splitting",
      "--minify",
      "--entry-naming=[name].mjs",
      "--chunk-naming=chunk-vb-[name]-[hash].mjs",
      "--outdir",
      outDir,
    ],
    { cwd: boardAppDir, stdio: "inherit" },
  );
  if ((built.status ?? 1) !== 0) process.exit(built.status ?? 1);
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

copyFileSync(resolve(boardAppDir, "dist/board-view.html"), resolve(outDir, "board-view.html"));
copyFileSync(resolve(boardAppDir, "LICENSE"), resolve(outDir, "LICENSE"));
copyFileSync(resolve(boardAppDir, "src/assets/OFL.txt"), resolve(outDir, "OFL.txt"));

const binScript = resolve(outDir, "bin", "vercel-board");
writeFileSync(
  binScript,
  `#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const extDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("scout vercel-board — Vercel Board MCP App server and hosted team board worker");
  console.log("");
  console.log("Usage:");
  console.log("  scout vercel-board mcp     Run the Vercel Board stdio MCP App server");
  console.log("  scout vercel-board worker  Print the installed worker path");
  process.exit(0);
}
if (args[0] === "worker") {
  console.log(resolve(extDir, "vercel-board-worker.mjs"));
  process.exit(0);
}
if (args[0] === "mcp") {
  process.env.VB_APP_HTML ??= resolve(extDir, "board-view.html");
  await import(new URL("../mcp-server.mjs", import.meta.url).href);
} else {
  console.log("Vercel Board extension installed at " + extDir);
  console.log("Run 'scout vercel-board --help' for subcommands.");
}
`,
  "utf8",
);
chmodSync(binScript, 0o755);

writeFileSync(
  resolve(outDir, "extension.json"),
  JSON.stringify(
    {
      api: 1,
      version: pkg.version ?? "0.1.0",
      summary: "Vercel Board MCP App server and hosted team board worker",
      command: "bin/vercel-board",
      mcp: { args: ["mcp"] },
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

console.log(`Built vercel-board extension -> ${outDir}`);
