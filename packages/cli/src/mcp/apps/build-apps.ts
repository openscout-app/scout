#!/usr/bin/env bun
/**
 * Bundles the Scout MCP App cards (`flight-tail`, `artifacts`, `show-preview`,
 * `radar`, `rooms`, `viewport`, `decision`, `board`) into self-contained
 * single-file HTML pages in `html/*.html` for the `ui://scout/*` resources
 * (loaded lazily on `resources/read`). Every page shares the card frame
 * (`card.ts`) and the card stylesheet (`card-css.ts`).
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cardCss } from "./card-css.ts";
import { pruneCss } from "./prune-css.ts";

const dir = dirname(fileURLToPath(import.meta.url));

async function bundleScript(entry: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [resolve(dir, entry)],
    target: "browser",
    format: "esm",
    // Readable output: directory reviewers read these pages, and minified
    // single-line bundles look obfuscated.
    minify: false,
    splitting: false,
  });
  if (!result.success) {
    const messages = result.logs.map((l) => l.message).join("\n");
    throw new Error(`Failed to bundle ${entry}:\n${messages}`);
  }
  const code = await result.outputs[0].text();
  return code.replaceAll("</script>", "<\\/script>");
}

/** A card page: the card stylesheet, pruned to what the client uses, and one bundled client. */
function wrapCard(title: string, scriptCode: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>${pruneCss(cardCss(), scriptCode)}</style>
</head>
<body>
<div id="app"></div>
<script type="module">${scriptCode}</script>
</body>
</html>`;
}

const pages = [
  ["flight-tail.html", "Scout Work", "flight-tail-client.ts"],
  ["artifacts.html", "Scout Overview", "artifacts-client.ts"],
  ["show-preview.html", "Scout Preview", "show-preview-client.ts"],
  ["radar.html", "Scout Radar", "radar-client.ts"],
  ["rooms.html", "Scout Messages", "rooms-client.ts"],
  ["viewport.html", "Scout Computer", "viewport-client.ts"],
  ["decision.html", "Scout Decision", "decision-client.ts"],
  ["board.html", "Scout Board", "board-client.ts"],
] as const;

const htmlDir = resolve(dir, "html");
mkdirSync(htmlDir, { recursive: true });

const manifest: Record<string, string> = {};
const sizes: string[] = [];
for (const [fileName, title, entry] of pages) {
  const html = wrapCard(title, await bundleScript(entry));
  writeFileSync(resolve(htmlDir, fileName), html, "utf8");
  manifest[fileName] = createHash("sha256").update(html, "utf8").digest("hex");
  sizes.push(`${fileName}=${Buffer.byteLength(html)}B`);
}

writeFileSync(resolve(htmlDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

console.log(`Bundled Scout MCP Apps into ${htmlDir}: ${sizes.join(", ")}`);
