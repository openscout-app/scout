#!/usr/bin/env bun
/**
 * Bundles the Scout MCP App cards (`flight-tail`, `artifacts`, `show-preview`,
 * `radar`, `rooms`, `viewport`, `decision`, `board`, `handoff`, `verification`, `work`) into self-contained
 * single-file HTML pages in `html/*.html` for the `ui://scout/*` resources
 * (loaded lazily on `resources/read`). Every page shares the card frame
 * (`card.ts`) and the card stylesheet (`card-css.ts`).
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { briefCss } from "./brief-css.ts";
import { cardCss, cardThemeCss } from "./card-css.ts";
import { controlPlaneCss } from "./control-plane-css.ts";
import { handoffCss } from "./handoff-css.ts";
import { coinCss, ledgerCss } from "./ledger-css.ts";
import { permissionCardCss } from "./permission-card-css.ts";
import { planCss } from "./plan-css.ts";
import { pruneCss } from "./prune-css.ts";
import { verificationCss } from "./verification-css.ts";
import { viewCss } from "./view-css.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(dir, "../../../../..");
process.chdir(repoRoot);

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
  // One tab per level instead of two spaces, without bundler path banners, split one-line guards,
  // or double blank lines: clean for directory review, and ~8% smaller across the pages.
  return code
    .replace(/^\/\/ (?:packages|node_modules)\/[^\n]*\n/gm, "")
    .replace(/^(?: {2})+/gm, (indent) => "\t".repeat(indent.length / 2))
    .replace(/^(\t*if \([^\n;{}]+\))\n\t+((?:return|continue|break|throw)\b[^\n;{}]*;)$/gm, "$1 $2")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .replaceAll("</script>", "<\\/script>");
}

/** A card page: the card stylesheet, pruned to what the client uses, and one bundled client. */
function wrapCard(title: string, scriptCode: string, work = false, css = cardCss()): string {
  const constraints = work ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'" />
<style>
.card{--scout-divider:var(--c-line);--scout-count:var(--c-ink)}
.card .c-row{border-top-color:var(--scout-divider)}
.card .c-age{color:var(--scout-count);font-variant-numeric:tabular-nums}
</style>
` : "";
  const rules = pruneCss(css, scriptCode);
  const theme = cardThemeCss(rules + constraints + scriptCode);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
${constraints}<title>${title}</title>
<style>${theme}
${rules.replace(/,\s+/g, ",").replace(/\s*\{\s*/g, "{").replace(/\n{2,}/g, "\n").trim()}</style>
</head>
<body>
<div id="app"></div>
<script type="module">${scriptCode}</script>
</body>
</html>`;
}

const pages = [
  ["flight-tail.html", "Scout Work", "flight-tail-client.ts"],
  ["artifacts.html", "Scout", "artifacts-client.ts"],
  ["show-preview.html", "Scout Preview", "show-preview-client.ts"],
  ["radar.html", "Scout Radar", "radar-client.ts"],
  ["rooms.html", "Scout Messages", "rooms-client.ts"],
  ["viewport.html", "Scout Computer", "viewport-client.ts"],
  ["decision.html", "Scout Decision", "decision-client.ts"],
  ["work.html", "Scout Work", "work-client.ts"],
  ["board.html", "Scout Board", "board-client.ts"],
  ["handoff.html", "Scout Handoff", "handoff-client.ts"],
  ["verification.html", "Scout Checks", "verification-client.ts"],
  ["view.html", "Scout View", "view-client.ts"],
] as const;

const htmlDir = resolve(dir, "html");
mkdirSync(htmlDir, { recursive: true });

const manifest: Record<string, string> = {};
const sizes: string[] = [];
for (const [fileName, title, entry] of pages) {
  const customCss = fileName === "flight-tail.html"
    ? cardCss() + ledgerCss() + planCss()
    : fileName === "radar.html"
      ? cardCss() + ledgerCss() + briefCss()
      : fileName === "artifacts.html"
        ? cardCss() + coinCss() + controlPlaneCss() + permissionCardCss()
        : fileName === "decision.html"
          ? cardCss() + permissionCardCss()
          : fileName === "handoff.html"
            ? cardCss() + coinCss() + handoffCss() + verificationCss()
            : fileName === "verification.html"
              ? cardCss() + verificationCss()
              : fileName === "view.html"
                ? cardCss() + ledgerCss() + viewCss() + permissionCardCss()
                : undefined;
  const isolated = ["work.html", "verification.html", "handoff.html"].includes(fileName);
  const html = wrapCard(title, await bundleScript(entry), isolated, customCss);
  writeFileSync(resolve(htmlDir, fileName), html, "utf8");
  manifest[fileName] = createHash("sha256").update(html, "utf8").digest("hex");
  sizes.push(`${fileName}=${Buffer.byteLength(html)}B`);
}

writeFileSync(resolve(htmlDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

console.log(`Bundled Scout MCP Apps into ${htmlDir}: ${sizes.join(", ")}`);
