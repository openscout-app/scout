#!/usr/bin/env node
// Builds three artifacts:
//   dist/board-viewer.mjs   the reusable component: mountBoardView, registerBlockRenderer, ... (ESM, no deps)
//   dist/board-viewer.css   its styles, with Geist / Geist Mono inlined as data: woff2
//   dist/board-view.html    the single-file MCP App (ext-apps SDK + component + CSS + fonts inlined)
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
await mkdir(here("./dist"), { recursive: true });

const font = async (f) => (await readFile(here(`./src/assets/${f}`))).toString("base64");
const fonts =
  `@font-face { font-family: "Geist"; src: url("data:font/woff2;base64,${await font("geist-latin.woff2")}") format("woff2"); font-weight: 100 900; font-display: swap; }\n` +
  `@font-face { font-family: "Geist Mono"; src: url("data:font/woff2;base64,${await font("geist-mono-latin.woff2")}") format("woff2"); font-weight: 100 900; font-display: swap; }\n`;
const css = fonts + (await readFile(here("./src/viewer.css"), "utf8"));
await writeFile(here("./dist/board-viewer.css"), css);

await build({
  entryPoints: [here("./src/mount.js")],
  outfile: here("./dist/board-viewer.mjs"),
  bundle: true,
  format: "esm",
  target: "es2022",
  legalComments: "none",
  banner: { js: "// @openscout/board-app board viewer. Import dist/board-viewer.css alongside." },
});

await build({
  entryPoints: [here("./extensions/scout-blocks.mjs")],
  outfile: here("./dist/scout-blocks.mjs"),
  bundle: true,
  format: "esm",
  target: "es2022",
  legalComments: "none",
});

const app = await build({ entryPoints: [here("./src/app.js")], bundle: true, format: "esm", target: "es2022", minify: true, write: false, legalComments: "none" });
const js = app.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = (await readFile(here("./src/board-view.html"), "utf8"))
  .replace("/*__VIEWER_CSS__*/", () => css.replace(/<\/style/gi, "<\\/style"))
  .replace("/*__APP_JS__*/", () => js);
await writeFile(here("./dist/board-view.html"), html);

for (const f of ["board-viewer.mjs", "board-viewer.css", "board-view.html"]) {
  const s = (await readFile(here(`./dist/${f}`))).length;
  console.log(`dist/${f} ${(s / 1024).toFixed(1)} KiB`);
}
