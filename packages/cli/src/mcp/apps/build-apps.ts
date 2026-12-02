#!/usr/bin/env bun
/**
 * Bundles the Scout MCP App clients (`flight-tail`, `artifacts`, `show-preview`)
 * with `@modelcontextprotocol/ext-apps` into self-contained single-file HTML
 * strings exported from `generated-apps.ts` for `ui://scout/*` resources.
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));

async function bundleScript(entry: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [resolve(dir, entry)],
    target: "browser",
    format: "esm",
    minify: true,
    splitting: false,
  });
  if (!result.success) {
    const messages = result.logs.map((l) => l.message).join("\n");
    throw new Error(`Failed to bundle ${entry}:\n${messages}`);
  }
  const code = await result.outputs[0].text();
  return code.replaceAll("</script>", "<\\/script>");
}

const SHARED_CSS = `
:root {
  --s-bg: var(--color-background-primary, #0e0e10);
  --s-surface: var(--color-background-secondary, #131316);
  --s-hover: rgba(255, 255, 255, 0.028);
  --s-selected: rgba(255, 255, 255, 0.048);
  --s-line: var(--color-border-secondary, rgba(255, 255, 255, 0.075));
  --s-line-strong: var(--color-border-primary, rgba(255, 255, 255, 0.13));
  --s-ink-1: var(--color-text-primary, #ecebe6);
  --s-ink-2: var(--color-text-secondary, #8f8e96);
  --s-ink-3: var(--color-text-tertiary, #5c5b63);
  --s-ok: #5ec288;
  --s-run: #6da4f5;
  --s-warn: #d4a359;
  --s-err: #d17474;
  --s-sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif);
  --s-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, monospace;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body {
  background: var(--s-bg);
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12.5px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
code, pre, .mono {
  font-family: var(--s-mono);
  font-variant-numeric: tabular-nums;
}

/* Shell & standalone card containers */
.shell {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  background: var(--s-bg);
  padding: 12px 16px 24px;
}
.card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  background: var(--s-bg);
  border: 1px solid var(--s-line-strong);
  border-radius: 8px;
}

/* Header & top bar */
.topbar, .head, .preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 28px;
}
.brand, .head-left, .head-right, .inline-actions, .files {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.title {
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--s-ink-1);
}
.count, .elapsed, .muted, .fid {
  font-size: 11px;
  color: var(--s-ink-2);
  font-family: var(--s-mono);
  font-variant-numeric: tabular-nums;
}
.muted-dim {
  font-size: 11px;
  color: var(--s-ink-3);
  font-family: var(--s-mono);
  font-variant-numeric: tabular-nums;
}
.agent {
  font-weight: 500;
  font-size: 12.5px;
  color: var(--s-ink-1);
  letter-spacing: -0.01em;
}

/* Underline tab bar — matches Board's Conversation | Tasks rail */
.tabbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  border-bottom: 1px solid var(--s-line);
}
.tabs {
  display: flex;
  align-items: center;
  gap: 16px;
}
.tab {
  appearance: none;
  background: transparent;
  border: none;
  border-bottom: 1.5px solid transparent;
  margin-bottom: -1px;
  padding: 6px 0 7px;
  font-family: var(--s-sans);
  font-size: 12px;
  font-weight: 500;
  color: var(--s-ink-2);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: color 120ms ease, border-color 120ms ease;
}
.tab:hover { color: var(--s-ink-1); }
.tab.active {
  color: var(--s-ink-1);
  border-bottom-color: var(--s-ink-1);
}
.tab-num {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  font-variant-numeric: tabular-nums;
}
.tab.active .tab-num { color: var(--s-ink-2); }

.subfilters {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-bottom: 6px;
}
.subfilter {
  appearance: none;
  background: transparent;
  border: none;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  cursor: pointer;
  padding: 1px 0;
  transition: color 120ms ease;
}
.subfilter:hover { color: var(--s-ink-2); }
.subfilter.active { color: var(--s-ink-1); }

/* Semantic dots & state labels — zero loud pill boxes */
.state-cell {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 450;
  white-space: nowrap;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  display: inline-block;
  flex-shrink: 0;
}
.dot-ok { background: var(--s-ok); }
.dot-run { background: var(--s-run); box-shadow: 0 0 0 2px rgba(109, 164, 245, 0.16); }
.dot-warn { background: var(--s-warn); }
.dot-err { background: var(--s-err); }
.dot-muted {
  background: transparent;
  box-shadow: inset 0 0 0 1.25px var(--s-ink-3);
}
.tone-ok { color: var(--s-ok); }
.tone-run { color: var(--s-run); }
.tone-warn { color: var(--s-warn); }
.tone-err { color: var(--s-err); }
.tone-muted { color: var(--s-ink-3); }

/* Minimal single-line representation for cancelled flights */
.card-cancelled {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 10px;
  background: transparent;
  border: 1px solid var(--s-line);
  border-radius: 6px;
  min-height: 32px;
}
.card-cancelled .agent {
  color: var(--s-ink-2);
  font-weight: 450;
  font-size: 12px;
}
.ledger-row-cancelled {
  opacity: 0.62;
}
.ledger-row-cancelled:hover,
.ledger-row-cancelled.selected {
  opacity: 1;
}

/* Hairline sections & editorial ledger tables */
.body {
  display: flex;
  flex-direction: column;
  gap: 20px;
  margin-top: 14px;
}
.section {
  display: flex;
  flex-direction: column;
}
.sec-bar {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 6px;
}
.sec-head {
  font-size: 11px;
  font-weight: 500;
  letter-spacing: 0.01em;
  color: var(--s-ink-2);
}
.ledger-head {
  display: grid;
  align-items: center;
  gap: 10px;
  padding: 0 6px 6px;
  border-bottom: 1px solid var(--s-line);
  font-size: 11px;
  color: var(--s-ink-3);
  font-weight: 450;
}
.ledger-head-shows {
  grid-template-columns: minmax(0, 1.8fr) minmax(90px, 0.9fr) 54px;
}
.ledger-head-flights {
  grid-template-columns: minmax(110px, 1.25fr) 74px 48px minmax(0, 1.55fr) 44px;
}
.col-r { text-align: right; }

.ledger-row {
  display: grid;
  align-items: center;
  gap: 10px;
  padding: 7px 6px;
  border-bottom: 1px solid var(--s-line);
  cursor: pointer;
  transition: background 100ms ease;
  min-width: 0;
}
.ledger-row:hover { background: var(--s-hover); }
.ledger-row.selected {
  background: var(--s-selected);
  box-shadow: inset 2px 0 0 var(--s-ink-2);
}
.ledger-row-shows {
  grid-template-columns: minmax(0, 1.8fr) minmax(90px, 0.9fr) 54px;
}
.ledger-row-flights {
  grid-template-columns: minmax(110px, 1.25fr) 74px 48px minmax(0, 1.55fr) 44px;
}

.cell-trunc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cell-primary {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.chev {
  font-size: 9.5px;
  color: var(--s-ink-3);
  width: 10px;
  flex-shrink: 0;
  text-align: center;
}
.row-label {
  color: var(--s-ink-1);
  font-weight: 450;
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-sub {
  color: var(--s-ink-2);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.row-sub-err {
  color: var(--s-err);
  opacity: 0.9;
}
.row-id-tag {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  flex-shrink: 0;
}

/* Inline hairline inspector drawer */
.inspector {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 11px 12px 12px 16px;
  background: rgba(255, 255, 255, 0.018);
  border-bottom: 1px solid var(--s-line);
  box-shadow: inset 2px 0 0 var(--s-line-strong);
}
.kv-grid {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 4px 12px;
  font-size: 11.5px;
}
.kv-k {
  color: var(--s-ink-3);
  font-weight: 450;
}
.kv-v {
  color: var(--s-ink-1);
  font-family: var(--s-mono);
  font-size: 11px;
  word-break: break-word;
}
.inspector-copy {
  font-size: 12px;
  line-height: 1.5;
  color: var(--s-ink-2);
  white-space: pre-wrap;
  word-break: break-word;
}
.err-quote {
  padding: 6px 10px;
  border-left: 2px solid var(--s-err);
  background: rgba(209, 116, 116, 0.06);
  color: #dfa0a0;
  font-family: var(--s-mono);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
}
.info-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  margin-top: 10px;
  border-left: 2px solid var(--s-ink-2);
  background: rgba(255, 255, 255, 0.03);
  color: var(--s-ink-2);
  font-size: 11.5px;
}

/* Whisper-quiet ghost buttons & mono file chips */
.btn, .pill {
  appearance: none;
  background: transparent;
  color: var(--s-ink-2);
  border: 1px solid var(--s-line-strong);
  border-radius: 5px;
  padding: 3px 8px;
  font-family: var(--s-sans);
  font-size: 11.5px;
  font-weight: 450;
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}
.btn:hover, .pill:hover {
  color: var(--s-ink-1);
  border-color: rgba(255, 255, 255, 0.22);
  background: rgba(255, 255, 255, 0.04);
}
.btn-ghost {
  border-color: transparent;
  padding: 2px 6px;
}
.btn-ghost:hover {
  border-color: transparent;
  background: rgba(255, 255, 255, 0.05);
}
.btn-danger {
  color: var(--s-err);
  border-color: rgba(209, 116, 116, 0.28);
}
.btn-danger:hover {
  color: #e69898;
  border-color: rgba(209, 116, 116, 0.45);
  background: rgba(209, 116, 116, 0.08);
}
.pill {
  font-family: var(--s-mono);
  font-size: 11px;
  padding: 2px 7px;
  border-color: var(--s-line);
  background: rgba(255, 255, 255, 0.02);
}
.pill-active {
  color: var(--s-ink-1);
  border-color: var(--s-ink-2);
  background: rgba(255, 255, 255, 0.08);
}
.meta-tag {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
}

/* 4-stage lifecycle progress rail (flight-tail) */
.stepper {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 0;
  border-top: 1px solid var(--s-line);
  border-bottom: 1px solid var(--s-line);
  font-family: var(--s-mono);
  font-size: 10.5px;
}
.step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--s-ink-3);
}
.step-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: currentColor;
}
.step-done { color: var(--s-ok); }
.step-active { color: var(--s-run); font-weight: 500; }
.step-warn { color: var(--s-warn); font-weight: 500; }
.step-err { color: var(--s-err); font-weight: 500; }
.step-muted { color: var(--s-ink-3); font-weight: 500; }
.step-line {
  flex: 1;
  height: 1px;
  background: var(--s-line);
  min-width: 12px;
}
.step-line-done { background: var(--s-ok); opacity: 0.45; }

/* Monospace tail stream */
.tail, .inline-tail {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 200px;
  overflow-y: auto;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--s-surface);
  border: 1px solid var(--s-line);
  font-family: var(--s-mono);
  font-size: 11px;
  line-height: 1.45;
}
.tail-row {
  display: grid;
  grid-template-columns: 54px 62px 1fr;
  gap: 8px;
  align-items: baseline;
}
.tail-ts { color: var(--s-ink-3); }
.tail-kind { color: var(--s-ink-2); text-transform: lowercase; font-size: 10.5px; }
.tail-msg { color: var(--s-ink-1); word-break: break-word; }

/* Inline artifact preview drawer */
.preview-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--s-surface);
  border: 1px solid var(--s-line-strong);
}
.preview-img {
  display: block;
  max-width: 100%;
  max-height: 300px;
  border-radius: 4px;
  object-fit: contain;
  background: #09090b;
  border: 1px solid var(--s-line);
}
.preview-code {
  max-height: 240px;
  overflow: auto;
  padding: 10px;
  border-radius: 4px;
  background: var(--s-bg);
  border: 1px solid var(--s-line);
  color: var(--s-ink-1);
  font-family: var(--s-mono);
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

/* Composer & review questions */
.followup {
  display: flex;
  gap: 6px;
  align-items: center;
  padding-top: 2px;
}
.input {
  flex: 1;
  min-width: 0;
  padding: 5px 9px;
  border-radius: 5px;
  border: 1px solid var(--s-line-strong);
  background: var(--s-surface);
  color: var(--s-ink-1);
  font-size: 12px;
  font-family: var(--s-sans);
}
.input::placeholder { color: var(--s-ink-3); }
.input:focus { outline: none; border-color: rgba(255, 255, 255, 0.28); }
.questions { display: flex; flex-direction: column; }
.q-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 0;
  border-bottom: 1px solid var(--s-line);
}
.q-text { flex: 1; font-size: 12px; color: var(--s-ink-1); }
.empty {
  font-size: 12px;
  color: var(--s-ink-3);
  padding: 10px 6px;
}

@media (max-width: 520px) {
  .ledger-head-flights, .ledger-row-flights {
    grid-template-columns: minmax(90px, 1.3fr) 68px 42px minmax(0, 1fr);
  }
  .hide-narrow { display: none; }
}
`;

function wrapHtml(title: string, scriptCode: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div id="app"></div>
<script type="module">${scriptCode}</script>
</body>
</html>`;
}

const flightTailJs = await bundleScript("flight-tail-client.ts");
const artifactsJs = await bundleScript("artifacts-client.ts");
const showPreviewJs = await bundleScript("show-preview-client.ts");

const flightTailHtml = wrapHtml("Scout Flight Tail", flightTailJs);
const artifactsHtml = wrapHtml("Scout Artifacts & Flights", artifactsJs);
const showPreviewHtml = wrapHtml("Scout Show Preview", showPreviewJs);

const out = `// Auto-generated by src/mcp/apps/build-apps.ts — do not edit by hand.
export const SCOUT_FLIGHT_TAIL_APP_HTML = ${JSON.stringify(flightTailHtml)};
export const SCOUT_ARTIFACTS_APP_HTML = ${JSON.stringify(artifactsHtml)};
export const SCOUT_SHOW_PREVIEW_APP_HTML = ${JSON.stringify(showPreviewHtml)};
`;

writeFileSync(resolve(dir, "generated-apps.ts"), out, "utf8");
console.log(
  `Bundled Scout MCP Apps: flight-tail=${flightTailHtml.length}B, artifacts=${artifactsHtml.length}B, show-preview=${showPreviewHtml.length}B`,
);
