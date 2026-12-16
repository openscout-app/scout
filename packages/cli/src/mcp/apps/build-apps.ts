#!/usr/bin/env bun
/**
 * Bundles all Scout MCP App clients (`flight-tail`, `artifacts`, `show-preview`,
 * `radar`, `rooms`, `viewport`, `decision`, `board`) with `@modelcontextprotocol/ext-apps`
 * into self-contained single-file HTML assets in `html/*.html`
 * for `ui://scout/*` resources (loaded lazily on `resources/read`).
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pruneCss } from "./prune-css.ts";
import theme from "./scout-theme.json";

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

/**
 * Scout color roles come from scout-theme.json, the structured snapshot that
 * extract-scout-theme.ts takes from the Scout app palette. The host still wins
 * where it sends MCP Apps style variables (--color-*, --font-sans).
 */
type ThemeMode = (typeof theme.modes)["dark"];

function themeTokens(mode: "dark" | "light"): Record<string, string> {
  const t: ThemeMode = theme.modes[mode];
  const a = theme.lineAlpha;
  const dark = mode === "dark";
  const mix = (color: string, pct: number, over = "transparent") => `color-mix(in oklch, ${color} ${pct}%, ${over})`;
  // Derived tokens read the resolved roles, so a host palette carries through.
  const ink = (pct: number, over = "transparent") => `color-mix(in srgb, var(--s-ink-1) ${pct}%, ${over})`;
  return {
    "--s-bg": `var(--color-background-primary, ${t.canvas})`,
    "--s-sheet": `var(--color-background-secondary, ${t.card})`,
    "--s-surface": `var(--color-background-tertiary, ${t.raised})`,
    "--s-hover": ink(3.2),
    "--s-selected": ink(5.5),
    "--s-line": `var(--color-border-secondary, ${ink(a.line)})`,
    "--s-line-strong": `var(--color-border-primary, ${ink(a.lineStrong)})`,
    "--s-line-hover": ink(a.lineEdge),
    "--s-ink-1": `var(--color-text-primary, ${t.ink})`,
    "--s-ink-2": `var(--color-text-secondary, ${t.muted})`,
    // The dim rung sits one step below muted, toward the canvas.
    "--s-ink-3": `var(--color-text-tertiary, ${mix("var(--s-ink-2)", dark ? 78 : 72, "var(--s-bg)")})`,
    // The MCP Apps spec has no accent key. Scout hosts send their accent as the
    // primary focus ring, which in Scout is the accent.
    "--s-accent": `var(--color-ring-primary, ${t.accent})`,
    "--s-accent-ink": t.accentInk,
    // "Ok" is a quiet slate, not a host green: settled states read as calm.
    "--s-ok": dark ? "oklch(0.78 0.035 225)" : "oklch(0.50 0.045 225)",
    "--s-run": "var(--s-accent)",
    "--s-warn": `var(--color-text-warning, ${t.warn})`,
    "--s-err": `var(--color-text-danger, ${t.error})`,
    "--s-info": `var(--color-text-info, ${t.info})`,
    "--s-ask": t.ask,
    "--s-accent-wash": mix("var(--s-accent)", dark ? 12 : 10),
    "--s-accent-line": mix("var(--s-accent)", dark ? 42 : 40),
    "--s-accent-soft": mix("var(--s-accent)", dark ? 22 : 20),
    "--s-err-wash": mix("var(--s-err)", dark ? 7 : 6),
    "--s-scrim": mix("var(--s-bg)", dark ? 78 : 86),
    "--s-bezel": t.frame,
    "--s-shadow": dark
      ? "0 1px 2px rgba(0, 0, 0, 0.35), 0 8px 24px -12px rgba(0, 0, 0, 0.55)"
      : "0 1px 2px rgba(0, 0, 0, 0.06), 0 8px 24px -14px rgba(0, 0, 0, 0.18)",
    "--sc-ground": mix("var(--s-bg)", 50, "var(--s-bezel)"),
    "--sc-well": mix("var(--s-bg)", 50, "var(--s-sheet)"),
    "--sc-plane": "var(--s-sheet)",
    "--sc-plane-raised": "var(--s-surface)",
    "--sc-select": t.select,
    "--sc-panel-light": dark
      ? "linear-gradient(180deg, rgb(255 255 255 / 0.03) 0, rgb(255 255 255 / 0) 40px)"
      : "linear-gradient(180deg, rgb(0 0 0 / 0.015) 0, rgb(0 0 0 / 0) 36px)",
    "--sc-edge-soft": ink(6, "var(--s-sheet)"),
    "--sc-edge": ink(13, "var(--s-sheet)"),
    "--sc-edge-strong": ink(22, "var(--s-sheet)"),
    "--sc-edge-ground": ink(12, "var(--s-bg)"),
  };
}

function themeCss(): string {
  const decls = (mode: "dark" | "light") =>
    Object.entries(themeTokens(mode)).map(([k, v]) => `  ${k}: ${v};`).join("\n");
  return `:root {
${decls("dark")}
  --s-sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif);
  --s-mono: var(--font-mono, ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, monospace);
  --s-ease: cubic-bezier(0.2, 0.7, 0.2, 1);
  --s-radius: 6px;
  color-scheme: dark;
}
:root[data-theme="light"] {
${decls("light")}
  color-scheme: light;
}`;
}

const SHARED_CSS = `
${themeCss()}
* { box-sizing: border-box; margin: 0; padding: 0; }
[hidden] { display: none !important; }
html, body {
  background: transparent;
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
  background: var(--s-sheet);
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
}

/* Scout-native flush flight card (graphite sheet + hairline bands) */
.flight-card {
  display: flex;
  flex-direction: column;
  background: var(--s-sheet);
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
  overflow: hidden;
}
.flight-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: nowrap;
  gap: 10px;
  min-height: 36px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--s-line);
}
.flight-head .head-left,
.flight-head .head-right {
  flex-wrap: nowrap;
}
.flight-head .head-left {
  flex: 1 1 auto;
  overflow: hidden;
}
.flight-head .head-right {
  flex: 0 0 auto;
}
.flight-head .agent-chip { flex-shrink: 0; }
.flight-head [data-head-harness] {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.flight-id-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.btn-icon-only {
  width: 25px;
  padding: 0;
  flex-shrink: 0;
}
.btn-refresh { flex-shrink: 0; }
.btn-refresh-busy {
  pointer-events: none;
}
.btn-icon {
  display: block;
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  opacity: 0.82;
}
.btn:hover .btn-icon,
.btn-follow-active .btn-icon,
.pill:hover .btn-icon,
.pill-active .btn-icon {
  opacity: 1;
}
.btn-spin {
  animation: scout-spin 650ms linear infinite;
}
@keyframes scout-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.scout-mark {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--s-ink-2);
  display: inline-block;
}
.scout-mark-active { color: var(--s-ink-1); }
.scout-mark-ok { color: var(--s-ink-2); }
.scout-mark-err { color: var(--s-err); }
.agent-wrap {
  display: inline-flex;
  align-items: baseline;
  gap: 0;
  min-width: 0;
  overflow: hidden;
}
.agent-host {
  font-family: var(--s-mono);
  font-size: 11px;
  color: var(--s-ink-3);
  font-weight: 400;
}
/* Copyable short ids: quiet mono tails, full value in title + clipboard */
.id-chip {
  appearance: none;
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  padding: 1px 5px;
  margin: 0 -1px;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 4px;
  color: var(--s-ink-3);
  font-family: var(--s-mono);
  font-size: 11px;
  line-height: 1.35;
  white-space: nowrap;
  cursor: copy;
  transition: color 120ms ease, background 120ms ease, border-color 120ms ease;
}
.id-chip:hover {
  color: var(--s-ink-1);
  background: var(--s-hover);
  border-color: var(--s-line);
}
.id-chip:focus-visible {
  outline: 2px solid var(--s-accent);
  outline-offset: 1px;
}
.id-chip .chip-label {
  color: var(--s-ink-3);
  opacity: 0.75;
  font-family: var(--s-sans);
  font-size: 10.5px;
}
.id-chip .chip-val {
  overflow: hidden;
  text-overflow: ellipsis;
}
.id-chip.chip-copied, .id-chip.chip-copied .chip-val { color: var(--s-ok); }
.id-chip.chip-copy-failed, .id-chip.chip-copy-failed .chip-val { color: var(--s-err); }
.agent-chip {
  margin-left: -5px;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12.5px;
  font-weight: 500;
  letter-spacing: -0.01em;
}
.agent-chip:hover { color: var(--s-ink-1); }
.host-chip { color: var(--s-ink-2); }
.host-chip.host-local .chip-val::before {
  content: "";
  display: inline-block;
  width: 5px;
  height: 5px;
  margin-right: 5px;
  border-radius: 999px;
  background: var(--s-ink-3);
  vertical-align: 1px;
}
.flight-ids {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 26px;
  padding: 2px 12px 2px 7px;
  border-bottom: 1px solid var(--s-line);
}
.flight-ids .ids-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
}
.prompt-toggle {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 1px 4px;
  background: transparent;
  border: 0;
  border-radius: 4px;
  color: var(--s-ink-3);
  font-family: var(--s-sans);
  font-size: 11px;
  cursor: pointer;
}
.prompt-toggle:hover, .prompt-toggle[aria-expanded="true"] { color: var(--s-ink-1); }
.prompt-toggle:focus-visible { outline: 2px solid var(--s-accent); outline-offset: 1px; }
.chevron { width: 10px; height: 10px; transition: transform 140ms ease; }
.chevron-open { transform: rotate(90deg); }
.prompt-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  background: var(--s-bg);
  border: 1px solid var(--s-line);
  border-radius: 5px;
}
.prompt-text {
  max-height: 180px;
  overflow: auto;
  margin: 0;
  color: var(--s-ink-2);
  font-family: var(--s-mono);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}
.prompt-foot {
  display: flex;
  justify-content: flex-end;
}
.id-chip-plain { font-family: var(--s-sans); }
.btn-show { flex-shrink: 0; }
.flight-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
}
.flight-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 2px;
}
.flight-dock {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border-top: 1px solid var(--s-line);
  background: var(--s-bg);
  transition: border-color 120ms ease;
}
.flight-dock:focus-within {
  border-top-color: var(--s-line-strong);
}
.flight-dock-input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: 0;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12px;
  line-height: 1.4;
  padding: 3px 0;
}
.flight-dock-input::placeholder { color: var(--s-ink-3); }
.flight-dock-input:focus { outline: none; }
.flight-dock-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 26px;
  padding: 0 11px;
  border-radius: 6px;
  background: var(--s-ink-1);
  color: var(--s-bg);
  border: 1px solid transparent;
  font-family: var(--s-sans);
  font-size: 11.5px;
  font-weight: 550;
  letter-spacing: -0.005em;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: opacity 120ms ease, transform 90ms ease, background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.flight-dock-btn:hover:not(:disabled) {
  opacity: 0.88;
}
.flight-dock-btn:active:not(:disabled) {
  transform: translateY(0.5px);
}
.flight-dock-btn:focus-visible {
  outline: 2px solid var(--s-accent);
  outline-offset: 2px;
}
.flight-dock-btn-idle {
  background: transparent;
  color: var(--s-ink-2);
  border-color: var(--s-line-strong);
}
.flight-dock-btn-idle:hover:not(:disabled) {
  opacity: 1;
  background: var(--s-hover);
  color: var(--s-ink-1);
  border-color: var(--s-line-hover);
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
.elapsed {
  display: inline-block;
  min-width: 56px;
  text-align: right;
  flex-shrink: 0;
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
  gap: 14px;
  overflow-x: auto;
  scrollbar-width: none;
}
.tabs::-webkit-scrollbar { display: none; }
.tab {
  white-space: nowrap;
  flex-shrink: 0;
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
.dot-run { background: var(--s-run); }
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
.ledger-head-flights {
  grid-template-columns: minmax(110px, 1.25fr) 74px 48px minmax(0, 1.55fr) 44px;
}
.col-r { text-align: right; }
.ledger-rule { border-top: 1px solid var(--s-line); }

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
  padding: 8px 6px 12px 22px;
  border-bottom: 1px solid var(--s-line);
}
.kv-grid {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  gap: 3px 12px;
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
  background: var(--s-err-wash);
  color: var(--s-ink-1);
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
  min-height: 22px;
  color: var(--s-ink-2);
  font-size: 11.5px;
}
.shell .info-strip { margin-top: 10px; }

/* Tactile hairline buttons & mono file chips */
.btn, .pill {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 25px;
  background: transparent;
  color: var(--s-ink-2);
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
  padding: 0 9px;
  font-family: var(--s-sans);
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: -0.005em;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease, transform 90ms ease;
}
.btn:hover:not(:disabled), .pill:hover:not(:disabled) {
  color: var(--s-ink-1);
  border-color: var(--s-line-hover);
  background: var(--s-hover);
}
.btn:active:not(:disabled), .pill:active:not(:disabled) {
  transform: translateY(0.5px);
}
.btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.btn:focus-visible, .pill:focus-visible {
  outline: 2px solid var(--s-accent);
  outline-offset: 2px;
}
.btn-ghost {
  border-color: transparent;
  padding: 0 7px;
}
.btn-ghost.btn-icon-only { padding: 0; }
.btn-ghost:hover:not(:disabled) {
  border-color: transparent;
}
/* Follow is the card's primary disclosure: ink text at rest, accent wash only while open. */
.btn-follow { color: var(--s-ink-1); }
.btn-follow-active,
.btn-follow-active:hover:not(:disabled) {
  background: var(--s-accent-wash);
  border-color: var(--s-accent-line);
}
/* Cancel is a routine action: neutral at rest, no alarm color. */
.btn-cancel { color: var(--s-ink-2); }
.pill {
  height: 24px;
  font-family: var(--s-mono);
  font-size: 11px;
  font-weight: 450;
  padding: 0 8px;
  border-color: var(--s-line);
}
.pill-active,
.pill-active:hover:not(:disabled) {
  color: var(--s-ink-1);
  border-color: var(--s-line-hover);
  background: var(--s-selected);
}
.meta-tag {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
}

/* Embedded in-app Scout Follow / Details webview drawer */
.follow-drawer {
  display: flex;
  flex-direction: column;
  border-radius: 6px;
  border: 1px solid var(--s-line-strong);
  background: var(--s-bg);
  overflow: hidden;
  margin-top: 2px;
}
.follow-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px 6px 10px;
  background: var(--s-surface);
  border-bottom: 1px solid var(--s-line);
}
.follow-url {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.follow-bar-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.follow-frame {
  display: block;
  width: 100%;
  height: 440px;
  border: 0;
  background: var(--s-bg);
}
.shell .follow-frame {
  height: 520px;
}

/* Native Work-centric tabs inside flight-tail (Overview · Swarm · Tail · Artifacts) */
.work-tabs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 0 10px;
  border-bottom: 1px solid var(--s-line);
  background: var(--s-sheet);
}
.work-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 8px;
  border: 0;
  background: transparent;
  color: var(--s-ink-3);
  font-family: var(--s-sans);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  transition: color 120ms var(--s-ease);
}
.work-tab:hover { color: var(--s-ink-1); }
.work-tab-active { color: var(--s-ink-1); }
.work-tab-active::after {
  content: "";
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: -1px;
  height: 1.5px;
  background: var(--s-accent);
  border-radius: 1px;
}
.work-tab-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 15px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--s-surface);
  border: 1px solid var(--s-line);
  font-family: var(--s-mono);
  font-size: 10px;
  color: var(--s-ink-2);
}
.work-tab-badge-active {
  background: var(--s-accent-wash);
  border-color: var(--s-accent-line);
  color: var(--s-accent);
}
.swarm-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 0 6px;
  font-size: 11px;
  color: var(--s-ink-2);
}
.swarm-list,
.artifact-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.swarm-row,
.artifact-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--s-line);
  border-radius: var(--s-radius);
  background: var(--s-surface);
  color: var(--s-ink-1);
  text-align: left;
  cursor: pointer;
  transition: border-color 120ms var(--s-ease), background 120ms var(--s-ease);
}
.swarm-row:hover,
.artifact-row:hover {
  border-color: var(--s-line-hover);
  background: var(--s-hover);
}
.swarm-row-selected,
.artifact-row-selected {
  border-color: var(--s-accent-line);
  background: var(--s-selected);
}
.swarm-row-main,
.artifact-row-main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.swarm-row-title,
.artifact-row-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.swarm-row-sub,
.artifact-row-sub {
  font-size: 11px;
  color: var(--s-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.swarm-row-meta,
.artifact-row-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
}
.tail-filter-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}
.waiting-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: var(--s-radius);
  border: 1px solid var(--s-accent-line);
  background: var(--s-accent-wash);
  color: var(--s-ink-1);
  font-size: 11.5px;
}

/* 4-stage lifecycle progress rail (flight-tail) — flush hairline band */
.stepper {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--s-line);
  font-family: var(--s-mono);
  font-size: 10.5px;
}
.step {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--s-ink-3);
  white-space: nowrap;
}
.step-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: transparent;
  box-shadow: inset 0 0 0 1.2px currentColor;
}
.step-done { color: var(--s-ink-2); }
.step-done .step-dot { background: var(--s-ink-2); box-shadow: none; }
.step-done-last { color: var(--s-ink-1); }
.step-done-last .step-dot { background: var(--s-ink-2); box-shadow: none; }
.step-active { color: var(--s-ink-1); font-weight: 500; }
.step-active .step-dot { background: var(--s-accent); box-shadow: none; }
.step-warn { color: var(--s-warn); font-weight: 500; }
.step-warn .step-dot { background: var(--s-warn); box-shadow: none; }
.step-err { color: var(--s-err); font-weight: 500; }
.step-err .step-dot { background: var(--s-err); box-shadow: none; }
.step-muted { color: var(--s-ink-3); font-weight: 500; }
.step-line {
  flex: 1;
  height: 1px;
  background: var(--s-line);
  min-width: 12px;
}
.step-line-done { background: var(--s-line-strong); opacity: 1; }

/* Monospace tail stream */
.tail, .inline-tail {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 200px;
  overflow-y: auto;
  font-family: var(--s-mono);
  font-size: 11px;
  line-height: 1.45;
}
.tail-row {
  display: grid;
  grid-template-columns: 54px 56px minmax(0, 1fr);
  gap: 10px;
  align-items: baseline;
}
.tail-ts { color: var(--s-ink-3); }
.tail-kind { color: var(--s-ink-3); text-transform: lowercase; font-size: 10.5px; }
.tail-msg { color: var(--s-ink-1); word-break: break-word; }
.tail-row:last-child .tail-kind { color: var(--s-ink-2); }

/* Inline artifact preview drawer */
.preview-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.shell .preview-box { margin-top: 12px; }
.preview-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--s-ink-1);
}
.preview-img {
  display: block;
  max-width: 100%;
  max-height: 300px;
  border-radius: 4px;
  object-fit: contain;
  background: var(--s-bg);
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
.input:focus { outline: none; border-color: var(--s-line-hover); }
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

/* ───────────── Shared polish layer: segmented rails, tags, avatars, pulse ───────────── */
.btn, .pill, .tab, .seg-btn, .opt-btn, .id-chip, .subfilter { -webkit-tap-highlight-color: transparent; }
.tab:focus-visible, .seg-btn:focus-visible, .subfilter:focus-visible {
  outline: 2px solid var(--s-accent);
  outline-offset: 2px;
  border-radius: 3px;
}
.seg {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.seg::-webkit-scrollbar { display: none; }
.seg-btn {
  appearance: none;
  position: relative;
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  flex-shrink: 0;
  padding: 4px 0;
  background: transparent;
  border: 0;
  color: var(--s-ink-3);
  font-family: var(--s-sans);
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: color 140ms var(--s-ease);
}
.seg-btn::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 1.5px;
  border-radius: 1px;
  background: var(--s-ink-1);
  transform: scaleX(0);
  transform-origin: center;
  transition: transform 180ms var(--s-ease);
}
.seg-btn:hover { color: var(--s-ink-1); }
.seg-btn.seg-active { color: var(--s-ink-1); }
.seg-btn.seg-active::after { transform: scaleX(1); }
.seg-num {
  font-family: var(--s-mono);
  font-size: 10px;
  color: var(--s-ink-3);
  font-variant-numeric: tabular-nums;
}
.head-sub {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* Live pulse: a soft ring that breathes behind working dots. */
.dot { position: relative; }
.dot-live::after {
  content: "";
  position: absolute;
  inset: -3px;
  border-radius: 999px;
  border: 1px solid currentColor;
  color: var(--s-run);
  opacity: 0;
  animation: scout-pulse 1.8s var(--s-ease) infinite;
}
@keyframes scout-pulse {
  0% { transform: scale(0.6); opacity: 0.75; }
  70% { transform: scale(1.5); opacity: 0; }
  100% { transform: scale(1.5); opacity: 0; }
}

/* Host & branch tags: hairline mono labels, never filled pills. */
.host-tag, .branch-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 140px;
  height: 17px;
  padding: 0 5px;
  border: 1px solid var(--s-line);
  border-radius: 4px;
  color: var(--s-ink-3);
  font-family: var(--s-mono);
  font-size: 10px;
  line-height: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex-shrink: 1;
}
.host-tag::before {
  content: "";
  width: 4px;
  height: 4px;
  border-radius: 999px;
  background: var(--s-ink-3);
  flex-shrink: 0;
}
.host-tag-local::before { background: var(--s-ok); }
.branch-tag svg { width: 10px; height: 10px; flex-shrink: 0; }
.branch-tag span { overflow: hidden; text-overflow: ellipsis; }
.tag-row {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
}

/* Monogram avatars — hue is derived from the author id, kept low-chroma. */
.avatar {
  --av-h: 30;
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  border-radius: 999px;
  background: hsl(var(--av-h) 22% 22%);
  box-shadow: inset 0 0 0 1px hsl(var(--av-h) 30% 40% / 0.55);
  color: hsl(var(--av-h) 45% 80%);
  font-family: var(--s-sans);
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  user-select: none;
}
:root[data-theme="light"] .avatar {
  background: hsl(var(--av-h) 40% 92%);
  box-shadow: inset 0 0 0 1px hsl(var(--av-h) 30% 70% / 0.6);
  color: hsl(var(--av-h) 40% 30%);
}
.avatar-sm { width: 18px; height: 18px; font-size: 8.5px; }

/* ───────────── Radar ───────────── */
.ledger-row-radar {
  grid-template-columns: minmax(110px, 1.15fr) minmax(0, 1.8fr) 52px;
}
.ledger-row:focus-visible {
  outline: 2px solid var(--s-accent);
  outline-offset: -2px;
}
.radar-group + .radar-group { margin-top: 14px; }
.radar-group .sec-bar { align-items: center; }
.sec-head-dot {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
.radar-group-waiting .ledger-row { box-shadow: inset 2px 0 0 var(--s-accent-line); }
.radar-group-waiting .ledger-row.selected { box-shadow: inset 2px 0 0 var(--s-accent); }
.radar-row-main {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.radar-row-main .row-sub { font-size: 11.5px; }
.radar-row-main .tag-row { flex-wrap: nowrap; overflow: hidden; }
.chev {
  transition: transform 160ms var(--s-ease), color 120ms ease;
}
.chev-open { transform: rotate(90deg); color: var(--s-ink-1); }
svg.chev { width: 10px; height: 10px; }
.brief {
  gap: 9px;
  padding: 10px 8px 12px 24px;
  background: linear-gradient(to bottom, var(--s-hover), transparent 70%);
  animation: scout-drawer 180ms var(--s-ease);
}
@keyframes scout-drawer {
  from { opacity: 0; transform: translateY(-3px); }
  to { opacity: 1; transform: none; }
}
.brief .kv-grid { grid-template-columns: 58px minmax(0, 1fr); gap: 4px 12px; }
.brief .kv-k {
  font-size: 10.5px;
  letter-spacing: 0.02em;
  text-transform: uppercase;
  color: var(--s-ink-3);
  padding-top: 1px;
}
.brief .kv-prose {
  font-family: var(--s-sans);
  font-size: 12px;
  line-height: 1.5;
  color: var(--s-ink-1);
}
.brief .tail { gap: 2px; max-height: 140px; padding-left: 0; }
.brief .tail-row { grid-template-columns: 8px 62px minmax(0, 1fr); gap: 8px; }
.host-card {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 6px 10px;
  border-bottom: 1px solid var(--s-line);
}
.host-card .agent { font-size: 12.5px; }

/* ───────────── Rooms ───────────── */
.room-list {
  display: flex;
  flex-direction: column;
  gap: 0;
  max-height: 340px;
  overflow-y: auto;
  scroll-behavior: smooth;
  overscroll-behavior: contain;
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 14px, #000 calc(100% - 14px), transparent 100%);
  mask-image: linear-gradient(to bottom, transparent 0, #000 14px, #000 calc(100% - 14px), transparent 100%);
  padding: 8px 0;
}
.room-msg {
  position: relative;
  display: grid;
  grid-template-columns: 22px minmax(0, 1fr);
  column-gap: 10px;
  row-gap: 2px;
  padding: 7px 6px 7px 4px;
  border-radius: 5px;
  transition: background 120ms ease;
}
.room-msg:hover { background: var(--s-hover); }
.room-msg.room-msg-cont { padding-top: 1px; }
.room-msg.room-msg-cont .avatar { visibility: hidden; height: 0; }
.room-msg .avatar { grid-row: 1 / span 3; margin-top: 1px; }
.room-msg.selected {
  background: var(--s-accent-wash);
  box-shadow: inset 2px 0 0 var(--s-accent);
}
.room-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 20px;
}
.room-msg-head .head-left { gap: 6px; flex-wrap: nowrap; overflow: hidden; }
.room-msg-head .agent {
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.room-msg-actions {
  display: inline-flex;
  gap: 2px;
  opacity: 0;
  transition: opacity 120ms ease;
}
.room-msg:hover .room-msg-actions,
.room-msg:focus-within .room-msg-actions,
.room-msg.selected .room-msg-actions { opacity: 1; }
.room-msg-actions .btn { height: 21px; padding: 0 6px; font-size: 11px; }
.room-msg-body {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--s-ink-1);
  white-space: pre-wrap;
  word-break: break-word;
}
.reply-ref {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  color: var(--s-ink-3);
  font-size: 11px;
}
.reply-ref::before {
  content: "";
  width: 10px;
  height: 7px;
  border-left: 1.25px solid var(--s-line-hover);
  border-top: 1.25px solid var(--s-line-hover);
  border-top-left-radius: 4px;
  margin-top: 4px;
  flex-shrink: 0;
}
.reply-ref .mono { font-size: 10.5px; }
.room-msg-sel { scroll-margin: 16px; }
.dock-reply {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  height: 20px;
  padding: 0 3px 0 7px;
  border-radius: 4px;
  background: var(--s-accent-wash);
  color: var(--s-ink-1);
  font-family: var(--s-mono);
  font-size: 10.5px;
}
.dock-reply button {
  appearance: none;
  display: inline-grid;
  place-items: center;
  width: 15px;
  height: 15px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--s-ink-2);
  cursor: pointer;
}
.dock-reply button:hover { background: var(--s-hover); color: var(--s-ink-1); }
.flight-dock { position: relative; }
.flight-dock::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: -1px;
  height: 1px;
  background: var(--s-accent);
  transform: scaleX(0);
  transition: transform 220ms var(--s-ease);
}
.flight-dock:focus-within::before { transform: scaleX(1); }
.flight-dock:focus-within { background: var(--s-sheet); }

/* ───────────── Viewport ───────────── */
.lease-strip {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 30px;
  padding: 6px 10px;
  border: 1px solid var(--s-line);
  border-radius: 5px;
  background: var(--s-bg);
  font-size: 11.5px;
  color: var(--s-ink-2);
  flex-wrap: wrap;
}
.lease-strip-active {
  border-color: var(--s-accent-line);
  background: var(--s-accent-wash);
}
.lease-strip .lease-label { color: var(--s-ink-1); font-weight: 550; }
.lease-strip .lease-sep { width: 1px; height: 12px; background: var(--s-line-strong); }
.lease-strip .lease-task {
  flex: 1 1 140px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.viewport-frame {
  position: relative;
  display: inline-block;
  max-width: 100%;
  align-self: flex-start;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--s-line-strong);
  background: var(--s-bezel);
  cursor: crosshair;
  box-shadow: var(--s-shadow);
}
.viewport-img {
  display: block;
  max-width: 100%;
  max-height: 360px;
  object-fit: contain;
}
.viewport-guide {
  position: absolute;
  pointer-events: none;
  background: var(--s-accent);
  opacity: 0;
  transition: opacity 120ms ease;
}
.viewport-guide-x { top: 0; bottom: 0; width: 1px; }
.viewport-guide-y { left: 0; right: 0; height: 1px; }
.viewport-frame:hover .viewport-guide { opacity: 0.35; }
.viewport-frame.has-pin .viewport-guide { opacity: 0.55; }
.viewport-pin {
  position: absolute;
  width: 18px;
  height: 18px;
  margin-left: -9px;
  margin-top: -9px;
  border-radius: 999px;
  border: 1.5px solid var(--s-accent);
  background: var(--s-accent-soft);
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.55), 0 0 0 4px var(--s-accent-wash);
  pointer-events: none;
  animation: scout-pin 220ms var(--s-ease);
}
.viewport-pin::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 50%;
  width: 3px;
  height: 3px;
  margin: -1.5px 0 0 -1.5px;
  border-radius: 999px;
  background: var(--s-accent);
}
@keyframes scout-pin {
  from { transform: scale(1.6); opacity: 0; }
  to { transform: none; opacity: 1; }
}
.viewport-hud {
  position: absolute;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--s-scrim);
  border: 1px solid var(--s-line-strong);
  color: var(--s-ink-1);
  font-family: var(--s-mono);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  transform: translate(12px, 12px);
}
.viewport-hud-flip-x { transform: translate(calc(-100% - 12px), 12px); }
.viewport-hud-flip-y { transform: translate(12px, calc(-100% - 12px)); }
.viewport-hud-flip-x.viewport-hud-flip-y { transform: translate(calc(-100% - 12px), calc(-100% - 12px)); }
.viewport-hud-live { opacity: 0; transition: opacity 120ms ease; }
.viewport-frame:hover .viewport-hud-live { opacity: 0.85; }
.stage-canvas, .arc-canvas {
  position: relative;
  border: 1px solid var(--s-line);
  border-radius: 6px;
  background-color: var(--s-bg);
  background-image: radial-gradient(var(--s-line) 0.8px, transparent 0.8px);
  background-size: 14px 14px;
  overflow: hidden;
}
.stage-display-bezel { fill: var(--s-bezel); stroke: var(--s-line-strong); }
.stage-display-screen { fill: var(--s-sheet); }
.stage-win rect { transition: stroke 120ms ease, fill-opacity 120ms ease; }
.stage-win { cursor: pointer; }
.stage-win:hover rect.stage-win-frame { stroke: var(--s-ink-2); fill-opacity: 1; }
.stage-win-front rect.stage-win-frame { stroke: var(--s-accent); }
.stage-win:focus-visible { outline: none; }
.stage-win:focus-visible rect.stage-win-frame { stroke: var(--s-accent); stroke-width: 2; }

/* ───────────── Board ───────────── */
/* Built on the shared Scout tokens: graphite sheets, hairline bands, 6px radii,
   host sans + mono ids, and the one Scout accent for live work. */
.bd {
  --bd-canvas: var(--s-bg);
  --bd-card: var(--s-sheet);
  /* Structure is grayscale; only Doing carries the accent. */
  --t-backlog: var(--sc-edge);
  --t-ready: var(--sc-edge-strong);
  --t-doing: var(--s-accent);
  --t-waiting: var(--s-ink-3);
  --t-review: var(--s-ink-2);
  --t-done: var(--s-ink-1);
  --t-dropped: var(--sc-edge-soft);
  /* Light comes from above: a soft wash at the top of the canvas, a lit rim on
     each raised edge, and a contact shadow underneath. */
  --bd-rim: inset 0 1px 0 color-mix(in srgb, var(--s-ink-1) 6%, transparent);
  --bd-lift: 0 1px 1px rgb(0 0 0 / 0.28), 0 4px 12px -6px rgb(0 0 0 / 0.5);
  --bd-grain: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .035 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 100vh;
  padding: 12px 16px 24px;
  background:
    var(--bd-grain),
    radial-gradient(120% 60% at 50% -10%, color-mix(in srgb, var(--s-ink-1) 4.5%, transparent), transparent 70%),
    var(--s-bg);
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12.5px;
  line-height: 1.45;
  white-space: normal;
  font-variant-numeric: tabular-nums;
}
:root[data-theme="light"] .bd {
  --bd-rim: inset 0 1px 0 rgb(255 255 255 / 0.9);
  --bd-lift: 0 1px 1px rgb(0 0 0 / 0.05), 0 4px 12px -6px rgb(0 0 0 / 0.14);
  background:
    radial-gradient(120% 60% at 50% -10%, rgb(255 255 255 / 0.7), transparent 70%),
    var(--s-bg);
  -webkit-font-smoothing: auto;
  -moz-osx-font-smoothing: auto;
}
.bd [data-tone="backlog"] { --tone: var(--t-backlog); }
.bd [data-tone="ready"] { --tone: var(--t-ready); }
.bd [data-tone="doing"] { --tone: var(--t-doing); }
.bd [data-tone="waiting"] { --tone: var(--t-waiting); }
.bd [data-tone="review"] { --tone: var(--t-review); }
.bd [data-tone="done"] { --tone: var(--t-done); }
.bd [data-tone="dropped"] { --tone: var(--t-dropped); }

/* Header */
.bd-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  flex-wrap: wrap;
  min-height: 28px;
}
.bd-titles { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.bd-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  color: var(--s-ink-3);
  font-size: 11.5px;
  font-weight: 500;
}
.bd-eyebrow svg { width: 12px; height: 12px; align-self: center; }
.bd-eyebrow::after { content: "/"; margin-left: 2px; color: var(--sc-edge-strong); }
.bd-name {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--s-ink-1);
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.3;
}
.bd-tools { display: flex; align-items: center; gap: 6px; min-width: 0; flex-wrap: wrap; }

/* Board switcher: Scout pills */
.bd-seg { display: inline-flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.bd-seg-btn {
  appearance: none;
  flex-shrink: 0;
  height: 24px;
  padding: 0 8px;
  background: transparent;
  border: 1px solid var(--s-line);
  border-radius: 6px;
  color: var(--s-ink-2);
  font-family: var(--s-sans);
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: -0.005em;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}
.bd-seg-btn:hover { color: var(--s-ink-1); border-color: var(--s-line-hover); background: var(--s-hover); }
.bd-seg-btn[aria-selected="true"] { color: var(--s-ink-1); border-color: var(--s-line-hover); background: var(--s-selected); }
.bd-seg-btn:focus-visible, .bd-icon-btn:focus-visible, .bd-title-link:focus-visible {
  outline: 2px solid var(--s-accent);
  outline-offset: 2px;
}
.bd-icon-btn {
  appearance: none;
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  width: 25px;
  height: 25px;
  padding: 0;
  background: transparent;
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
  color: var(--s-ink-2);
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}
.bd-icon-btn:hover { color: var(--s-ink-1); border-color: var(--s-line-hover); background: var(--s-hover); }
.bd-icon-btn svg { width: 12px; height: 12px; }
.bd-icon-btn[aria-busy="true"] svg { animation: scout-spin 650ms linear infinite; }

/* Summary */
.bd-summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 16px;
}
.bd-dist { display: flex; gap: 2px; height: 3px; min-width: 0; }
.bd-dist-seg { min-width: 4px; border-radius: 1px; background: var(--tone); }
.bd-dist-empty { flex: 1; border-radius: 1px; background: var(--s-line); }
.bd-metrics {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--s-ink-3);
  font-size: 11.5px;
  white-space: nowrap;
}
.bd-metric { display: inline-flex; align-items: center; gap: 4px; }
.bd-metric b { color: var(--s-ink-1); font: 500 11.5px/1 var(--s-mono); }
.bd-metric-live b { color: var(--s-accent); }
.bd-metric-err b { color: var(--s-err); }
.bd-metric-err svg { width: 11px; height: 11px; color: var(--s-err); }

.bd-notice {
  padding: 8px 10px;
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
  background: var(--s-err-wash);
  color: var(--s-err);
  font-size: 12px;
}

/* Lanes: graphite sheets with a hairline head band, like a flight card */
.bd-lanes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(224px, 1fr));
  gap: 8px;
  align-items: start;
}
.bd-lane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--s-ink-1) 2.5%, transparent), transparent 120px),
    var(--sc-well);
  border: 1px solid var(--s-line);
  border-radius: 8px;
  box-shadow: inset 0 1px 2px rgb(0 0 0 / 0.18);
  overflow: hidden;
}
:root[data-theme="light"] .bd-lane { box-shadow: inset 0 1px 2px rgb(0 0 0 / 0.04); }
.bd-lane-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 34px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--s-line);
  background: color-mix(in srgb, var(--s-sheet) 55%, transparent);
}
.bd-glyph { width: 12px; height: 12px; flex-shrink: 0; color: var(--s-ink-3); }
.bd-lane[data-tone="doing"] .bd-glyph { color: var(--s-accent); }
.bd-lane-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--s-ink-1);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: -0.005em;
}
.bd-lane-count { margin-left: auto; flex-shrink: 0; color: var(--s-ink-3); font: 400 11px/1 var(--s-mono); }
.bd-lane-cards { display: flex; flex-direction: column; gap: 6px; padding: 6px; }
.bd-lane-done .bd-card { background: transparent; box-shadow: none; border-color: var(--s-line); }
.bd-lane-done .bd-title { color: var(--s-ink-2); }
.bd-more { padding: 2px 4px 4px; color: var(--s-ink-3); font-size: 11px; }

/* Cards */
.bd-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 9px 10px 10px;
  background:
    linear-gradient(180deg, color-mix(in srgb, var(--s-surface) 70%, transparent), transparent 48px),
    var(--s-sheet);
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
  box-shadow: var(--bd-rim), var(--bd-lift);
  transition: border-color 120ms ease, box-shadow 160ms var(--s-ease), transform 160ms var(--s-ease);
}
.bd-card:hover {
  border-color: var(--s-line-hover);
  box-shadow: var(--bd-rim), 0 1px 1px rgb(0 0 0 / 0.3), 0 10px 22px -10px rgb(0 0 0 / 0.6);
}
:root[data-theme="light"] .bd-card:hover {
  box-shadow: var(--bd-rim), 0 1px 1px rgb(0 0 0 / 0.06), 0 10px 22px -10px rgb(0 0 0 / 0.2);
}
.bd-card-lapsed { border-color: color-mix(in srgb, var(--s-err) 45%, var(--s-line-strong)); }
.bd-card-top { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 6px; min-width: 0; min-height: 18px; }
.bd-ref { margin-right: auto; color: var(--s-ink-3); font: 400 10.5px/1 var(--s-mono); white-space: nowrap; }
.bd-prio, .bd-review, .bd-src {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  height: 18px;
  padding: 0 5px;
  background: transparent;
  border: 1px solid var(--s-line);
  border-radius: 4px;
  color: var(--s-ink-2);
  font: 450 10.5px/1 var(--s-mono);
  white-space: nowrap;
}
.bd-prio svg { width: 10px; height: 10px; }
.bd-prio-high svg { color: var(--s-accent); }
.bd-prio-urgent { color: var(--s-err); border-color: color-mix(in srgb, var(--s-err) 40%, transparent); background: var(--s-err-wash); }
.bd-prio-urgent svg { color: var(--s-err); }
.bd-title {
  color: var(--s-ink-1);
  font-size: 12.5px;
  font-weight: 500;
  letter-spacing: -0.005em;
  line-height: 1.4;
  text-wrap: pretty;
  overflow-wrap: anywhere;
}
.bd-title-link {
  appearance: none;
  display: block;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  text-align: left;
  cursor: pointer;
  font-family: inherit;
}
.bd-title-link:hover { text-decoration: underline; text-decoration-color: var(--s-line-hover); text-underline-offset: 3px; }

.bd-card-foot { display: flex; align-items: center; gap: 8px; min-width: 0; }
.bd-agent { display: inline-flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
.bd-agent-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.bd-agent-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--s-ink-1);
  font-size: 12px;
  font-weight: 500;
  letter-spacing: -0.005em;
  line-height: 1.15;
}
.bd-agent-sub {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--s-ink-3);
  font-size: 11px;
  line-height: 1.15;
}
.bd-agent-sub-live { color: var(--s-accent); }
.bd-unowned { flex: 1 1 auto; color: var(--s-ink-3); font-size: 11.5px; }
.bd-src { display: inline-block; margin-left: auto; max-width: 45%; overflow: hidden; text-overflow: ellipsis; line-height: 16px; color: var(--s-ink-3); }

/* Lease */
.bd-pulse { position: relative; flex-shrink: 0; width: 5px; height: 5px; border-radius: 50%; background: var(--s-accent); }
.bd-pulse::after {
  content: "";
  position: absolute;
  inset: -3px;
  border-radius: 50%;
  border: 1px solid var(--s-accent);
  opacity: 0;
  animation: bd-pulse 2s var(--s-ease) infinite;
}
@keyframes bd-pulse {
  0% { transform: scale(0.5); opacity: 0.7; }
  80%, 100% { transform: scale(1.4); opacity: 0; }
}
.bd-lease-time {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--s-ink-3);
  font: 400 11px/1 var(--s-mono);
  white-space: nowrap;
}
.bd-lease-time svg { width: 11px; height: 11px; }
.bd-ring { width: 10px; height: 10px; }
.bd-lapsed {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 8px;
  background: var(--s-err-wash);
  border: 1px solid color-mix(in srgb, var(--s-err) 30%, transparent);
  border-radius: 5px;
}
.bd-lapsed svg { width: 12px; height: 12px; flex-shrink: 0; margin-top: 1px; color: var(--s-err); }
.bd-lapsed-title { color: var(--s-err); font-size: 11.5px; font-weight: 500; }
.bd-lapsed-detail { margin-top: 1px; color: var(--s-ink-2); font-size: 11.5px; line-height: 1.4; }

/* Empty columns */
.bd-tray { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; padding-top: 10px; border-top: 1px solid var(--s-line); }
.bd-tray-label { margin-right: 4px; color: var(--s-ink-3); font-size: 11px; }
.bd-tray-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 7px 0 6px;
  border: 1px solid var(--s-line);
  border-radius: 6px;
  color: var(--s-ink-2);
  font-size: 11px;
  white-space: nowrap;
}
.bd-tray-item .bd-glyph { width: 11px; height: 11px; }

.bd-empty {
  display: grid;
  place-items: center;
  min-height: 200px;
  border: 1px dashed var(--s-line-strong);
  border-radius: 6px;
  color: var(--s-ink-3);
  font-size: 12px;
}
.bd-skeleton { height: 56px; border-radius: 6px; background: var(--s-hover); animation: bd-fade 1.2s ease-in-out infinite alternate; }
@keyframes bd-fade { to { opacity: 0.4; } }

@media (max-width: 560px) {
  .bd-summary { grid-template-columns: 1fr; gap: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .bd-pulse::after, .bd-skeleton, .bd-icon-btn[aria-busy="true"] svg { animation: none; }
}

/* ───────────── Decisions ───────────── */
.decision-list { display: flex; flex-direction: column; gap: 8px; }
.decision {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 10px 12px 11px 14px;
  border: 1px solid var(--s-line);
  border-radius: 6px;
  background: var(--s-bg);
  transition: border-color 140ms ease, background 140ms ease;
}
.decision:focus-visible { outline: 2px solid var(--s-accent); outline-offset: 1px; }
.decision-open {
  border-color: var(--s-line-strong);
  background: var(--s-sheet);
}
.decision-open::before {
  content: "";
  position: absolute;
  left: -1px;
  top: 9px;
  bottom: 9px;
  width: 2px;
  border-radius: 0 2px 2px 0;
  background: var(--s-accent);
}
.decision-settled { background: transparent; }
.decision-settled .decision-title { color: var(--s-ink-2); font-weight: 450; }
.decision-settled .decision-body { color: var(--s-ink-3); }
.decision-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.decision-title {
  font-size: 13px;
  font-weight: 550;
  letter-spacing: -0.01em;
  line-height: 1.35;
  color: var(--s-ink-1);
}
.decision-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 3px;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
}
.decision-meta .state-open { color: var(--s-accent); }
.decision-body {
  font-size: 12px;
  line-height: 1.55;
  color: var(--s-ink-2);
  white-space: pre-wrap;
  word-break: break-word;
}
.decision-answer {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  color: var(--s-ink-2);
}
.decision-answer .kv-k { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.02em; }
.decision-answer strong { color: var(--s-ink-1); font-weight: 500; }
.opt-row { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 2px; }
.opt-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: 28px;
  padding: 0 11px 0 6px;
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
  background: transparent;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 120ms ease, background 120ms ease, transform 90ms ease;
}
.opt-btn:hover:not(:disabled) { border-color: var(--s-accent-line); background: var(--s-accent-wash); }
.opt-btn:active:not(:disabled) { transform: translateY(0.5px); }
.opt-btn:focus-visible { outline: 2px solid var(--s-accent); outline-offset: 2px; }
.opt-btn:disabled { opacity: 0.5; cursor: default; }
.opt-btn.opt-sent { border-color: var(--s-accent); background: var(--s-accent-wash); opacity: 1; }
.opt-key {
  display: inline-grid;
  place-items: center;
  min-width: 16px;
  height: 16px;
  padding: 0 3px;
  border: 1px solid var(--s-line-strong);
  border-radius: 3px;
  color: var(--s-ink-3);
  font-family: var(--s-mono);
  font-size: 9.5px;
  line-height: 1;
}
.opt-btn:hover .opt-key, .opt-btn:focus-visible .opt-key { color: var(--s-ink-1); border-color: var(--s-accent-line); }
.decision-divider {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 0 2px;
  color: var(--s-ink-3);
  font-size: 10.5px;
  letter-spacing: 0.02em;
}
.decision-divider::after { content: ""; flex: 1; height: 1px; background: var(--s-line); }

/* ───────────── Show Preview: Atlas & Before/After ───────────── */
.arc-toolbar {
  position: absolute;
  right: 8px;
  bottom: 8px;
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--s-line-strong);
  border-radius: 6px;
  background: var(--s-scrim);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  overflow: hidden;
}
.arc-toolbar button {
  appearance: none;
  height: 24px;
  min-width: 26px;
  padding: 0 7px;
  border: 0;
  background: transparent;
  color: var(--s-ink-2);
  font-family: var(--s-mono);
  font-size: 11px;
  cursor: pointer;
}
.arc-toolbar button + button,
.arc-toolbar span { border-left: 1px solid var(--s-line); }
.arc-toolbar button:hover { color: var(--s-ink-1); background: var(--s-hover); }
.arc-toolbar button:focus-visible { outline: 2px solid var(--s-accent); outline-offset: -2px; }
.arc-toolbar span {
  padding: 0 7px;
  color: var(--s-ink-3);
  font-family: var(--s-mono);
  font-size: 10px;
  line-height: 24px;
  min-width: 42px;
  text-align: center;
}
.arc-canvas svg { display: block; touch-action: none; }
.arc-canvas.arc-panning { cursor: grabbing; }
.arc-edge { fill: none; stroke: var(--s-line-hover); stroke-width: 1.25; }
.arc-edge-hot { stroke: var(--s-accent); stroke-width: 1.6; }
.arc-edge-label { fill: var(--s-ink-3); font-family: var(--s-mono); font-size: 9.5px; }
.arc-edge-label-bg { fill: var(--s-bg); }
.arc-node { cursor: pointer; outline: none; }
.arc-node-frame {
  fill: var(--s-sheet);
  stroke: var(--s-line-strong);
  stroke-width: 1;
  transition: stroke 120ms ease;
}
.arc-node:hover .arc-node-frame { stroke: var(--s-ink-3); }
.arc-node:focus-visible .arc-node-frame,
.arc-node-sel .arc-node-frame { stroke: var(--s-accent); stroke-width: 1.6; }
.arc-node-dim { opacity: 0.45; }
.arc-node-rail { fill: var(--s-line-strong); }
.arc-node-sel .arc-node-rail { fill: var(--s-accent); }
.arc-node-label { fill: var(--s-ink-1); font-family: var(--s-sans); font-size: 12px; font-weight: 550; }
.arc-node-sub { fill: var(--s-ink-3); font-family: var(--s-mono); font-size: 9.5px; }
.arc-badge-bg { fill: var(--s-hover); stroke: var(--s-line-strong); }
.arc-badge-text { font-family: var(--s-mono); font-size: 8.5px; fill: var(--s-ink-2); letter-spacing: 0.03em; }
.arc-badge-ok .arc-badge-bg { fill: rgba(78, 184, 122, 0.12); stroke: rgba(78, 184, 122, 0.45); }
.arc-badge-ok .arc-badge-text { fill: var(--s-ok); }
.arc-badge-err .arc-badge-bg { fill: var(--s-err-wash); stroke: rgba(209, 116, 116, 0.45); }
.arc-badge-err .arc-badge-text { fill: var(--s-err); }
.arc-badge-warn .arc-badge-bg { fill: var(--s-accent-wash); stroke: var(--s-accent-line); }
.arc-badge-warn .arc-badge-text { fill: var(--s-accent); }
.compare-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.compare-stage {
  position: relative;
  width: 100%;
  border-radius: 6px;
  overflow: hidden;
  border: 1px solid var(--s-line-strong);
  background: var(--s-bezel);
  user-select: none;
  touch-action: none;
  cursor: ew-resize;
  box-shadow: var(--s-shadow);
}
.compare-img {
  display: block;
  width: 100%;
  max-height: 340px;
  object-fit: contain;
  pointer-events: none;
  -webkit-user-drag: none;
}
.compare-before {
  position: absolute;
  inset: 0;
}
.compare-divider {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 0;
  pointer-events: none;
}
.compare-divider::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: -0.75px;
  width: 1.5px;
  background: var(--s-accent);
  box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.35);
}
.compare-grip {
  position: absolute;
  top: 50%;
  left: 0;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  margin: -14px 0 0 -14px;
  border-radius: 999px;
  background: var(--s-scrim);
  border: 1.5px solid var(--s-accent);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
  color: var(--s-accent);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  transition: transform 140ms var(--s-ease), background 140ms ease;
}
.compare-grip svg { width: 14px; height: 14px; }
.compare-stage:hover .compare-grip,
.compare-stage.compare-dragging .compare-grip { transform: scale(1.08); }
.compare-stage.compare-dragging .compare-grip { background: var(--s-accent); color: var(--s-bg); }
.compare-badge {
  position: absolute;
  top: 8px;
  padding: 2px 7px;
  border-radius: 999px;
  font-family: var(--s-mono);
  font-size: 10px;
  letter-spacing: 0.02em;
  color: var(--s-ink-1);
  background: var(--s-scrim);
  border: 1px solid var(--s-line-strong);
  pointer-events: none;
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  transition: opacity 140ms ease;
}
.compare-badge-l { left: 8px; }
.compare-badge-r { right: 8px; }
.compare-foot {
  display: flex;
  align-items: center;
  gap: 10px;
}
.compare-slider {
  flex: 1;
  min-width: 0;
  height: 16px;
  accent-color: var(--s-accent);
  cursor: ew-resize;
  background: transparent;
}
.compare-pct {
  min-width: 34px;
  text-align: right;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  font-variant-numeric: tabular-nums;
}

/* ───────────── Scout-Framed Direction A Control Plane (Global + Pane) ───────────── */
.scout-mark {
  width: 17px;
  height: 17px;
  flex-shrink: 0;
  color: var(--s-ink-1);
}
/* Harness coin (ui-kit harnessCoin): Scout's one harness mark, the same
   machined plate as the app's HarnessCoin. Shape: coin (round) or plate
   (rounded square). Size: sm 16, md 20, lg 24, xl 32. The glyph takes the
   harness tint when it has one and the ink when its brand is black and white. */
.hcoin {
  --hcoin: 24px;
  position: relative;
  display: inline-grid;
  place-items: center;
  flex-shrink: 0;
  box-sizing: border-box;
  width: var(--hcoin);
  height: var(--hcoin);
  padding: calc(var(--hcoin) * 0.21);
  border-radius: 30%;
  color: var(--hcoin-tint, var(--s-ink-1));
  background: linear-gradient(180deg,
    color-mix(in srgb, var(--s-ink-1) 10%, var(--s-surface)),
    color-mix(in srgb, var(--s-ink-1) 3%, var(--s-surface)));
  box-shadow: 0 0 0 1px var(--s-line-strong), inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 1px 2px rgba(0, 0, 0, 0.18);
}
:root[data-theme="light"] .hcoin {
  background: linear-gradient(180deg, #ffffff, color-mix(in srgb, var(--s-ink-1) 4%, #ffffff));
  box-shadow: 0 0 0 1px var(--s-line-strong), inset 0 1px 0 rgba(255, 255, 255, 0.9), 0 1px 2px rgba(20, 20, 30, 0.08);
}
.hcoin[data-shape="coin"] { border-radius: 50%; padding: calc(var(--hcoin) * 0.24); }
.hcoin[data-size="sm"] { --hcoin: 16px; }
.hcoin[data-size="md"] { --hcoin: 20px; }
.hcoin[data-size="xl"] { --hcoin: 32px; }
.hcoin svg { display: block; width: 100%; height: 100%; overflow: visible; }
/* At small sizes hairline parts of a logo (Claude's rays, Grok's slash) fade;
   a third of a pixel of same-colour outline keeps them solid. */
.hcoin svg [fill="currentColor"] { stroke: currentColor; stroke-width: 0.3px; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
.hcoin[data-mono] {
  padding: 0;
  color: hsl(var(--av-h) 45% 78%);
  font: 500 calc(var(--hcoin) * 0.4)/1 var(--s-mono);
  text-transform: uppercase;
}
:root[data-theme="light"] .hcoin[data-mono] { color: hsl(var(--av-h) 40% 32%); }
.hcoin-live::after {
  content: "";
  position: absolute;
  right: -3px;
  bottom: -3px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--s-accent);
  box-shadow: 0 0 0 2px var(--s-sheet);
}
.harness-tag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 5px;
  border: 1px solid var(--sc-edge);
  border-radius: 3px;
  color: var(--s-ink-2);
  font-family: var(--s-mono);
  font-size: 10px;
  letter-spacing: 0.02em;
  text-transform: lowercase;
  white-space: nowrap;
  flex-shrink: 0;
}
.cp-code {
  font-family: var(--s-mono);
  font-size: 0.91em;
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--s-hover);
  color: var(--s-ink-1);
}

/* Outer Scout shell: ground tray + left rail + framed plane sheet */
.cp-shell {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  height: 100vh;
  background: var(--sc-plane);
  overflow: hidden;
}
.cp-rail {
  display: none;
  flex-direction: column;
  gap: 12px;
  background: var(--sc-ground);
  padding: 8px 8px 10px 10px;
  overflow-y: auto;
  min-height: 0;
  min-width: 0;
}
.cp-frame-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--sc-plane);
}
.cp-sheet {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--sc-panel-light), var(--sc-plane);
  overflow: hidden;
}

@media (min-width: 960px) {
  .cp-shell {
    grid-template-columns: 216px minmax(0, 1fr);
    background: var(--sc-ground);
  }
  .cp-shell.cp-rail-collapsed {
    grid-template-columns: 52px minmax(0, 1fr);
  }
  .cp-rail {
    display: flex;
  }
  .cp-frame-wrap {
    background: var(--sc-ground);
    padding: 8px 8px 8px 0;
  }
  .cp-sheet {
    border: 1px solid var(--sc-edge);
    border-radius: 8px;
  }
  .cp-narrow-head {
    display: none !important;
  }
}

/* Rail header — locked to the same 40px top band datum as the sheet trail bar */
.cp-rail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 40px;
  padding: 0 6px;
  flex-shrink: 0;
}
.cp-rail-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--s-ink-1);
}
.cp-rail-collapse {
  appearance: none;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 5px;
  width: 24px;
  height: 24px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--s-ink-3);
  cursor: pointer;
  flex-shrink: 0;
  transition: color 120ms ease, background 120ms ease, border-color 120ms ease;
}
.cp-rail-collapse:hover {
  color: var(--s-ink-1);
  background: var(--s-hover);
  border-color: var(--sc-edge-ground);
}
.cp-rail-scope {
  padding: 0 2px;
}
.cp-rail-scope select,
.cp-menu-scope select {
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--sc-edge-ground);
  border-radius: 6px;
  background: var(--sc-well);
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12px;
  outline: none;
  cursor: pointer;
}
.cp-rail-scope select:focus-visible,
.cp-menu-scope select:focus-visible {
  border-color: var(--s-accent-line);
}

/* Rail navigation groups — Scout integer 28px rows & 24px headers */
.cp-rail-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.cp-rail-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 24px;
  padding: 0 8px;
  font-size: 10px;
  font-weight: 500;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--s-ink-3);
}
.cp-rail-item {
  appearance: none;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  height: 28px;
  padding: 0 8px;
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--s-ink-2);
  font-family: var(--s-sans);
  font-size: 12.5px;
  font-weight: 450;
  text-align: left;
  cursor: pointer;
  width: 100%;
  min-width: 0;
  transition: color 100ms ease, background 100ms ease;
}
.cp-rail-item:hover {
  color: var(--s-ink-1);
  background: var(--s-hover);
}
.cp-rail-item.active {
  color: var(--s-ink-1);
  background: var(--sc-select);
  font-weight: 550;
}
.cp-rail-ico {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--s-ink-3);
}
.cp-rail-item:hover .cp-rail-ico,
.cp-rail-item.active .cp-rail-ico {
  color: var(--s-ink-1);
}
.cp-rail-item-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-rail-count {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.cp-rail-count-hot {
  color: var(--s-accent);
  font-weight: 600;
}
.cp-rail-key {
  font-family: var(--s-mono);
  font-size: 10px;
  color: var(--s-ink-3);
  opacity: 0;
  transition: opacity 100ms ease;
  flex-shrink: 0;
}
.cp-rail-item:hover .cp-rail-key,
.cp-menu .cp-rail-key {
  opacity: 0.75;
}

/* Collapsed icon-rail mode */
.cp-rail-collapsed .cp-rail {
  padding: 8px 6px 10px;
  align-items: center;
}
.cp-rail-collapsed .cp-rail-head {
  flex-direction: column;
  height: auto;
  gap: 6px;
  padding: 4px 0;
}
.cp-rail-collapsed .cp-rail-brand-label,
.cp-rail-collapsed .cp-rail-scope,
.cp-rail-collapsed .cp-rail-label,
.cp-rail-collapsed .cp-rail-item-text,
.cp-rail-collapsed .cp-rail-count,
.cp-rail-collapsed .cp-rail-key,
.cp-rail-collapsed .cp-rail-live-group,
.cp-rail-collapsed .cp-rail-jump-label {
  display: none;
}
.cp-rail-collapsed .cp-rail-item {
  width: 34px;
  height: 30px;
  padding: 0;
  justify-content: center;
  position: relative;
}
.cp-rail-collapsed .cp-rail-item .cp-rail-pip {
  display: block;
}
.cp-rail-pip {
  display: none;
  position: absolute;
  top: 5px;
  right: 5px;
  width: 5px;
  height: 5px;
  border-radius: 999px;
}
.cp-rail-pip-hot { background: var(--s-accent); }
.cp-rail-pip-live { background: var(--s-ok); }
.cp-rail-collapsed .cp-rail-jump {
  width: 34px;
  height: 30px;
  padding: 0;
  justify-content: center;
}
.cp-rail-collapsed .cp-rail-status-text {
  display: none;
}
.cp-rail-status {
  display: flex;
  align-items: center;
  gap: 7px;
  height: 26px;
  padding: 0 8px;
  color: var(--s-ink-3);
  font-family: var(--s-mono);
  font-size: 10.5px;
  min-width: 0;
}
.cp-rail-collapsed .cp-rail-status {
  justify-content: center;
  padding: 0;
}
.cp-rail-status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Live now pinned list inside the rail */
.cp-rail-live {
  appearance: none;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  padding: 6px 8px;
  width: 100%;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  transition: background 100ms ease;
}
.cp-rail-live:hover { background: var(--s-hover); }
.cp-rail-live.active { background: var(--sc-select); }
.cp-rail-live-top {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  font-size: 12px;
  color: var(--s-ink-1);
}
.cp-rail-live-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.cp-rail-live-meta {
  padding-left: 13px;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-rail-empty {
  padding: 4px 8px;
  font-size: 11.5px;
  color: var(--s-ink-3);
}
.cp-rail-foot {
  margin-top: auto;
  padding-top: 8px;
  border-top: 1px solid var(--sc-edge-ground);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cp-rail-jump {
  appearance: none;
  background: var(--sc-well);
  border: 1px solid var(--sc-edge-ground);
  border-radius: 6px;
  height: 28px;
  padding: 0 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  color: var(--s-ink-2);
  font-family: var(--s-sans);
  font-size: 12px;
  cursor: pointer;
  width: 100%;
  transition: color 120ms ease, border-color 120ms ease;
}
.cp-rail-jump:hover {
  color: var(--s-ink-1);
  border-color: var(--sc-edge-strong);
}
.cp-kbd {
  font-family: var(--s-mono);
  font-size: 10px;
  line-height: 1;
  padding: 2px 5px;
  border: 1px solid var(--sc-edge);
  border-radius: 4px;
  color: var(--s-ink-3);
  flex-shrink: 0;
}

/* Narrow (<960px) single-row header with grouped destination switcher */
.cp-narrow-head {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 12px;
  border-bottom: 1px solid var(--sc-edge-soft);
  background: var(--sc-ground);
  flex-shrink: 0;
}
.cp-dest-btn {
  appearance: none;
  background: var(--sc-plane);
  border: 1px solid var(--sc-edge);
  border-radius: 6px;
  height: 26px;
  padding: 0 8px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12.5px;
  font-weight: 550;
  cursor: pointer;
  min-width: 0;
}
.cp-dest-btn:hover { border-color: var(--sc-edge-strong); }
.cp-dest-caret {
  font-size: 9px;
  color: var(--s-ink-3);
}
.cp-narrow-right {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.cp-attn-pip {
  appearance: none;
  background: var(--s-accent-wash);
  border: 1px solid var(--s-accent-line);
  border-radius: 5px;
  height: 24px;
  padding: 0 7px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--s-accent);
  font-family: var(--s-mono);
  font-size: 11px;
  font-weight: 550;
  cursor: pointer;
}

/* Shared 40px Trail / Breadcrumb bar inside the framed sheet */
.cp-trail-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 16px;
  border-bottom: 1px solid var(--sc-edge-soft);
  flex-shrink: 0;
  min-width: 0;
}
.cp-back-btn {
  appearance: none;
  background: transparent;
  border: 1px solid var(--sc-edge);
  border-radius: 5px;
  height: 24px;
  padding: 0 8px;
  color: var(--s-ink-2);
  font-family: var(--s-sans);
  font-size: 11.5px;
  cursor: pointer;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.cp-back-btn:hover:not(:disabled) {
  color: var(--s-ink-1);
  border-color: var(--sc-edge-strong);
}
.cp-back-btn:disabled {
  opacity: 0.36;
  cursor: default;
}
.cp-crumbs {
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 1;
  overflow: hidden;
  font-size: 12px;
}
.cp-crumb-sep {
  color: var(--s-ink-3);
  padding: 0 6px;
  flex-shrink: 0;
}
.cp-crumb {
  appearance: none;
  background: transparent;
  border: 0;
  padding: 2px 0;
  color: var(--s-ink-2);
  font-family: var(--s-sans);
  font-size: 12px;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 240px;
}
.cp-crumb:hover { color: var(--s-ink-1); }
.cp-crumb-current {
  color: var(--s-ink-1);
  font-weight: 550;
  cursor: default;
}
.cp-trail-right {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.cp-filter-seg {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  padding: 2px;
  border: 1px solid var(--sc-edge);
  border-radius: 6px;
  background: var(--sc-well);
}
.cp-filter-seg button {
  appearance: none;
  background: transparent;
  border: 0;
  border-radius: 4px;
  padding: 2px 8px;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  cursor: pointer;
}
.cp-filter-seg button:hover { color: var(--s-ink-1); }
.cp-filter-seg button.active {
  color: var(--s-ink-1);
  background: var(--sc-select);
}
.cp-scope-chip {
  appearance: none;
  background: var(--sc-well);
  border: 1px solid var(--sc-edge);
  border-radius: 4px;
  height: 22px;
  padding: 0 7px;
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-2);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.cp-scope-chip:hover { color: var(--s-ink-1); border-color: var(--sc-edge-strong); }

/* Destination switcher dropdown menu + ⌘K Command Palette */
.cp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: transparent;
}
.cp-scrim {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: color-mix(in srgb, var(--sc-ground) 64%, transparent);
}
.cp-menu {
  position: fixed;
  top: 42px;
  left: 12px;
  z-index: 45;
  width: min(260px, calc(100vw - 24px));
  max-height: calc(100vh - 60px);
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--sc-edge-strong);
  border-radius: 8px;
  background: var(--sc-plane-raised);
  box-shadow: var(--s-shadow);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.cp-menu-scope {
  padding-top: 8px;
  border-top: 1px solid var(--sc-edge-soft);
}
.cp-palette {
  position: fixed;
  top: 52px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 55;
  width: min(520px, calc(100vw - 24px));
  max-height: min(440px, calc(100vh - 80px));
  display: flex;
  flex-direction: column;
  border: 1px solid var(--sc-edge-strong);
  border-radius: 10px;
  background: var(--sc-plane-raised);
  box-shadow: var(--s-shadow);
  overflow: hidden;
}
.cp-pal-input {
  height: 42px;
  padding: 0 14px;
  border: 0;
  border-bottom: 1px solid var(--sc-edge);
  background: transparent;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 13px;
  outline: none;
}
.cp-pal-input::placeholder { color: var(--s-ink-3); }
.cp-pal-list {
  overflow-y: auto;
  padding: 6px;
  flex: 1;
  min-height: 0;
}
.cp-pal-group {
  padding: 8px 8px 4px;
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--s-ink-3);
}
.cp-pal-item {
  appearance: none;
  background: transparent;
  border: 0;
  border-radius: 6px;
  width: 100%;
  min-height: 30px;
  padding: 5px 8px;
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.cp-pal-item:hover,
.cp-pal-item.active {
  background: var(--sc-select);
}
.cp-pal-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-pal-hint {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  flex-shrink: 0;
  max-width: 42%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-pal-foot {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 7px 12px;
  border-top: 1px solid var(--sc-edge-soft);
  font-size: 11px;
  color: var(--s-ink-3);
}

/* Cross-entity Linked block inside the inspector */
.cp-links {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-top: 10px;
  border-top: 1px solid var(--sc-edge-soft);
}
.cp-link-row {
  appearance: none;
  background: transparent;
  border: 0;
  border-radius: 5px;
  padding: 6px 8px;
  margin: 0 -8px;
  display: grid;
  grid-template-columns: 70px minmax(0, 1fr) auto 10px;
  align-items: center;
  gap: 8px;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.cp-link-row:hover { background: var(--s-hover); }
.cp-link-kind {
  font-family: var(--s-mono);
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--s-ink-3);
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.cp-link-row-hot .cp-link-kind { color: var(--s-accent); }
.cp-link-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.cp-link-sub {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  white-space: nowrap;
}
.cp-link-go {
  color: var(--s-ink-3);
  font-size: 12px;
}

.cp-split {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}
.cp-split.cp-split-launchpad {
  grid-template-columns: minmax(0, 1fr) !important;
}
.cp-split.cp-split-launchpad .cp-inspector-pane {
  display: none !important;
}
.cp-ledger {
  overflow-y: auto;
  padding: 6px 20px 36px;
  min-width: 0;
}
.cp-ledger-inner {
  max-width: 780px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.cp-inspector-pane {
  display: none;
  overflow-y: auto;
  border-left: 1px solid var(--sc-edge-soft);
  background: var(--sc-well);
  padding: 18px 20px 36px;
  min-width: 0;
}

/* Vercel × Palantir Architectural Launchpad */
.cp-launchpad {
  width: 100%;
  max-width: 820px;
  margin: 0 auto;
  padding: 20px 4px 48px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.cp-stage-atm {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 22px 16px 20px;
  border-radius: 6px;
}
.cp-stage-atm::before {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  background-image: radial-gradient(color-mix(in srgb, var(--s-ink-1) 14%, transparent) 1px, transparent 1px);
  background-size: 18px 18px;
  -webkit-mask-image: radial-gradient(ellipse 72% 78% at 50% 42%, #000 18%, transparent 100%);
  mask-image: radial-gradient(ellipse 72% 78% at 50% 42%, #000 18%, transparent 100%);
  opacity: 0.45;
}
.cp-launch-head {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 9px;
}
.cp-reticle {
  position: relative;
  width: 46px;
  height: 46px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sc-well);
  border: 1px solid var(--sc-edge);
  color: var(--s-ink-1);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
.cp-reticle::before,
.cp-reticle::after {
  content: "";
  position: absolute;
  inset: -4px;
  pointer-events: none;
}
.cp-reticle::before {
  background:
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 0 0 / 6px 1px no-repeat,
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 0 0 / 1px 6px no-repeat,
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 100% 0 / 6px 1px no-repeat,
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 100% 0 / 1px 6px no-repeat,
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 0 100% / 6px 1px no-repeat,
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 0 100% / 1px 6px no-repeat,
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 100% 100% / 6px 1px no-repeat,
    linear-gradient(var(--s-ink-3), var(--s-ink-3)) 100% 100% / 1px 6px no-repeat;
  opacity: 0.5;
}
.cp-reticle .scout-mark {
  width: 24px;
  height: 24px;
}
.cp-frame-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 560;
  letter-spacing: -0.01em;
  color: var(--s-ink-1);
}
.cp-frame-title .scout-mark {
  width: 15px;
  height: 15px;
}
.cp-frame-badge {
  font-family: var(--s-mono);
  font-size: 9.5px;
  font-weight: 500;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--s-ink-3);
  padding: 1px 5px;
  border: 1px solid var(--sc-edge);
  border-radius: 3px;
}
.cp-launch-sub {
  font-family: var(--s-mono);
  font-size: 10.5px;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--s-ink-3);
}
.cp-launch-search-wrap {
  position: relative;
  z-index: 2;
  width: 100%;
  max-width: 560px;
  margin: 0 auto;
}
.cp-launch-search {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 40px;
  padding: 0 13px;
  border: 1px solid var(--sc-edge);
  border-radius: 6px;
  background: var(--sc-well);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
  transition: border-color 120ms ease, background 120ms ease, box-shadow 120ms ease;
}
.cp-launch-search:focus-within {
  border-color: var(--sc-edge-strong);
  background: var(--sc-plane-raised);
  box-shadow: 0 0 0 1px var(--sc-edge);
}
.cp-launch-search-ico {
  width: 14px;
  height: 14px;
  color: var(--s-ink-3);
  flex-shrink: 0;
}
.cp-launch-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--s-ink-1);
  font-family: var(--s-sans);
  font-size: 12.5px;
  outline: none;
}
.cp-launch-search input::placeholder {
  color: var(--s-ink-3);
}
.cp-launch-results {
  margin-top: 6px;
  border: 1px solid var(--sc-edge-strong);
  border-radius: 6px;
  background: var(--sc-plane-raised);
  padding: 6px;
  max-height: 280px;
  overflow-y: auto;
  box-shadow: var(--s-shadow);
}

/* Unified 1px Hairline Architectural Matrix (Vercel × Palantir) */
.cp-matrix-wrap {
  position: relative;
  border: 1px solid var(--sc-edge);
  background: var(--sc-edge);
}
.cp-cross {
  position: absolute;
  width: 9px;
  height: 9px;
  pointer-events: none;
  z-index: 3;
}
.cp-cross::before,
.cp-cross::after {
  content: "";
  position: absolute;
  background: var(--s-ink-3);
  opacity: 0.65;
}
.cp-cross::before { left: 4px; top: 0; width: 1px; height: 9px; }
.cp-cross::after { top: 4px; left: 0; width: 9px; height: 1px; }
.cp-cross-tl { top: -5px; left: -5px; }
.cp-cross-tr { top: -5px; right: -5px; }
.cp-cross-bl { bottom: -5px; left: -5px; }
.cp-cross-br { bottom: -5px; right: -5px; }

.cp-matrix {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 1px;
  background: var(--sc-edge-soft);
}
.cp-cell {
  position: relative;
  overflow: hidden;
  appearance: none;
  border: 0;
  background: var(--sc-well);
  padding: 16px 18px 16px;
  min-height: 126px;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  transition: background 120ms ease;
}
.cp-cell:hover {
  background: var(--sc-plane-raised);
}
.cp-cell-4 { grid-column: span 4; }
.cp-cell-2 { grid-column: span 2; }
.cp-cell-3 { grid-column: span 3; }

.cp-cell-hot {
  background: linear-gradient(180deg, var(--s-accent-wash) 0%, transparent 55%), var(--sc-well);
}
.cp-cell-hot:hover {
  background: linear-gradient(180deg, var(--s-accent-wash) 0%, transparent 65%), var(--sc-plane-raised);
}
.cp-cell-err {
  background: linear-gradient(180deg, var(--s-err-wash) 0%, transparent 55%), var(--sc-well);
}
.cp-cell-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.cp-cell-idx {
  font-family: var(--s-mono);
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--s-ink-3);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.cp-cell-idx b {
  color: var(--s-ink-2);
  font-weight: 550;
}
.cp-cell:hover .cp-cell-idx b,
.cp-cell-live .cp-cell-idx b {
  color: var(--s-ink-1);
}
.cp-cell-hot .cp-cell-idx b {
  color: var(--s-accent);
}
.cp-cell-stat {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-family: var(--s-mono);
  font-size: 10px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--s-ink-3);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.cp-cell-stat-hot { color: var(--s-accent); font-weight: 600; }
.cp-cell-stat-live { color: var(--s-ok); font-weight: 600; }
.cp-cell-stat-err { color: var(--s-err); font-weight: 600; }
.cp-cell-go {
  font-family: var(--s-mono);
  font-size: 11px;
  color: var(--s-ink-3);
  opacity: 0;
  transform: translate(-2px, 2px);
  transition: opacity 120ms ease, transform 120ms ease;
}
.cp-cell:hover .cp-cell-go {
  opacity: 0.9;
  transform: translate(0, 0);
}

/* Cell 01: Vercel-style Flight Cadence Barcode */
.cp-barcode {
  display: flex;
  align-items: flex-end;
  gap: 3px;
  height: 22px;
  padding-bottom: 4px;
  border-bottom: 1px solid var(--sc-edge-soft);
}
.cp-bar {
  flex: 1;
  min-width: 3px;
  max-width: 10px;
  border-radius: 1px;
  background: color-mix(in srgb, var(--s-ink-2) 38%, transparent);
  transition: background 120ms ease;
}
.cp-bar-ok { background: color-mix(in srgb, var(--s-ink-1) 42%, transparent); }
.cp-bar-live { background: var(--s-ok); }
.cp-bar-err { background: var(--s-err); }
.cp-bar-muted { background: color-mix(in srgb, var(--s-ink-3) 26%, transparent); }
.cp-cell:hover .cp-bar-ok { background: color-mix(in srgb, var(--s-ink-1) 62%, transparent); }

/* Cell 02: Swiss / Palantir Decisions Readout */
.cp-big-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-top: 2px;
}
.cp-big-num {
  font-family: var(--s-mono);
  font-size: 32px;
  font-weight: 300;
  line-height: 1;
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
  color: var(--s-ink-2);
}
.cp-big-num-hot {
  color: var(--s-accent);
  font-weight: 400;
}
.cp-big-tag {
  font-family: var(--s-mono);
  font-size: 10px;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--s-ink-3);
}

/* Cell 03: Micro Wireframe Previews */
.cp-thumb-stack {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-top: auto;
}
.cp-thumb-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.cp-wireframe {
  width: 36px;
  height: 24px;
  flex-shrink: 0;
  border: 1px solid var(--sc-edge);
  background: var(--sc-ground);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--s-ink-3);
}
.cp-cell:hover .cp-wireframe {
  border-color: var(--sc-edge-strong);
  color: var(--s-ink-2);
}

/* Cell 04: Palantir Mesh Node Strip */
.cp-node-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.cp-node-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 20px;
  padding: 0 7px;
  border: 1px solid var(--sc-edge);
  background: var(--sc-ground);
  font-family: var(--s-mono);
  font-size: 10px;
  color: var(--s-ink-2);
}

/* Cell 05: Rooms Comms Pulse */
.cp-room-pulse {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  margin-top: auto;
}

/* Cell 06: Desktop Spatial Window Blueprint */
.cp-stage-row {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  margin-top: auto;
}
.cp-blueprint {
  width: 54px;
  height: 34px;
  flex-shrink: 0;
  padding: 3px;
  border: 1px solid var(--sc-edge);
  background: var(--sc-ground);
  display: grid;
  grid-template-columns: 1.35fr 1fr;
  grid-template-rows: 1fr 1fr;
  gap: 2px;
}
.cp-bp-pane {
  border: 1px solid var(--sc-edge);
  background: color-mix(in srgb, var(--s-ink-2) 8%, transparent);
}
.cp-bp-pane-main {
  grid-row: span 2;
  background: color-mix(in srgb, var(--s-ink-1) 12%, transparent);
}
.cp-cell-live .cp-bp-pane-main {
  border-color: color-mix(in srgb, var(--s-ok) 55%, var(--sc-edge));
  background: color-mix(in srgb, var(--s-ok) 14%, transparent);
}

/* Shared Cell Copy */
.cp-cell-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  margin-top: auto;
}
.cp-cell-primary {
  font-size: 13px;
  line-height: 1.35;
  font-weight: 500;
  letter-spacing: -0.01em;
  color: var(--s-ink-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-cell-quiet .cp-cell-primary {
  color: var(--s-ink-2);
  font-weight: 430;
}
.cp-cell-secondary {
  font-family: var(--s-mono);
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--s-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Subtle one-shot arrival shimmer on first launchpad visit */
@keyframes cp-sheen {
  0% { transform: translateX(-130%) skewX(-18deg); opacity: 0; }
  18% { opacity: 1; }
  82% { opacity: 0.9; }
  100% { transform: translateX(240%) skewX(-18deg); opacity: 0; }
}
@keyframes cp-mark-sheen {
  0% { opacity: 0.55; filter: brightness(0.95); }
  45% { opacity: 1; filter: brightness(1.35); }
  100% { opacity: 1; filter: brightness(1); }
}
.cp-launch-intro .cp-reticle .scout-mark {
  animation: cp-mark-sheen 900ms cubic-bezier(0.22, 0.72, 0.25, 1) both;
}
.cp-launch-intro .cp-launch-search {
  position: relative;
  overflow: hidden;
}
.cp-launch-intro .cp-launch-search::after,
.cp-launch-intro .cp-cell::after {
  content: "";
  position: absolute;
  inset: 0;
  width: 55%;
  pointer-events: none;
  background: linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.05) 50%, transparent 100%);
  transform: translateX(-130%) skewX(-18deg);
  animation: cp-sheen 880ms cubic-bezier(0.22, 0.72, 0.25, 1) both;
}
:root[data-theme="light"] .cp-launch-intro .cp-launch-search::after,
:root[data-theme="light"] .cp-launch-intro .cp-cell::after {
  background: linear-gradient(90deg, transparent 0%, rgba(255, 255, 255, 0.72) 50%, transparent 100%);
}
.cp-launch-intro .cp-launch-search::after { animation-delay: 40ms; }
.cp-launch-intro .cp-cell:nth-child(1)::after { animation-delay: 90ms; }
.cp-launch-intro .cp-cell:nth-child(2)::after { animation-delay: 140ms; }
.cp-launch-intro .cp-cell:nth-child(3)::after { animation-delay: 170ms; }
.cp-launch-intro .cp-cell:nth-child(4)::after { animation-delay: 210ms; }
.cp-launch-intro .cp-cell:nth-child(5)::after { animation-delay: 240ms; }
.cp-launch-intro .cp-cell:nth-child(6)::after { animation-delay: 280ms; }
@media (prefers-reduced-motion: reduce) {
  .cp-launch-intro .cp-reticle .scout-mark,
  .cp-launch-intro .cp-launch-search::after,
  .cp-launch-intro .cp-cell::after {
    animation: none !important;
  }
}
.cp-interest {
  display: flex;
  flex-direction: column;
}
.cp-interest-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 2px 8px;
  font-family: var(--s-mono);
  font-size: 10px;
  font-weight: 500;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--s-ink-3);
}
.cp-interest-list {
  border-top: 1px solid var(--sc-edge-soft);
}
.cp-interest-row {
  appearance: none;
  background: transparent;
  border: 0;
  border-bottom: 1px solid var(--sc-edge-soft);
  width: 100%;
  padding: 9px 8px;
  display: flex;
  align-items: center;
  gap: 9px;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: background 100ms ease;
}
.cp-interest-row:hover {
  background: var(--s-hover);
}
.cp-interest-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 480;
  color: var(--s-ink-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-interest-meta {
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  white-space: nowrap;
  flex-shrink: 0;
}
.cp-interest-go {
  color: var(--s-ink-3);
  font-size: 12px;
  flex-shrink: 0;
}
.cp-sheet-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 28px;
  padding: 0 14px;
  border-top: 1px solid var(--sc-edge-soft);
  font-family: var(--s-mono);
  font-size: 10.5px;
  color: var(--s-ink-3);
  flex-shrink: 0;
}
.cp-sheet-foot-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
@media (min-width: 960px) {
  .cp-sheet-foot { display: none; }
  .cp-split {
    grid-template-columns: minmax(0, 1fr) 400px;
  }
  .cp-inspector-pane {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .cp-inline-only {
    display: none !important;
  }
}
@media (min-width: 1240px) {
  .cp-split {
    grid-template-columns: minmax(0, 1fr) 420px;
  }
}
@media (max-width: 760px) {
  .cp-launchpad { padding: 14px 0 32px; gap: 16px; }
  .cp-stage-atm { padding: 16px 8px 14px; }
  .cp-matrix { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .cp-cell-4 { grid-column: span 2; }
  .cp-cell-2, .cp-cell-3 { grid-column: span 1; }
}
@media (max-width: 480px) {
  .cp-matrix { grid-template-columns: minmax(0, 1fr); }
  .cp-cell-4, .cp-cell-2, .cp-cell-3 { grid-column: span 1; }
  .cp-cell { min-height: 98px; padding: 13px 14px; }
}
@media (max-width: 520px) {
  .cp-ledger { padding: 6px 12px 28px; }
  .cp-trail-bar { padding: 0 12px; }
  .cp-link-row { grid-template-columns: 60px minmax(0, 1fr) 10px; }
  .cp-link-sub { display: none; }
}

/* 4-metric hairline overview strip */
.cp-metrics {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  border-bottom: 1px solid var(--s-line);
}
@media (max-width: 620px) {
  .cp-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.cp-metric {
  appearance: none;
  background: transparent;
  border: 0;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 13px 14px 13px 0;
  transition: background 120ms ease;
}
.cp-metric:hover { background: var(--s-hover); }
.cp-metric + .cp-metric {
  padding-left: 14px;
  border-left: 1px solid var(--s-line);
}
@media (max-width: 620px) {
  .cp-metric:nth-child(3) { border-left: 0; padding-left: 0; border-top: 1px solid var(--s-line); }
  .cp-metric:nth-child(4) { border-top: 1px solid var(--s-line); }
}
.cp-metric-k {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--s-ink-2);
}
.cp-metric-v {
  font-size: 24px;
  font-weight: 500;
  line-height: 1.05;
  letter-spacing: -0.02em;
  color: var(--s-ink-1);
  font-variant-numeric: tabular-nums;
}
.cp-metric-v-hot { color: var(--s-accent); }
.cp-metric-sub {
  font-size: 11px;
  color: var(--s-ink-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Editorial 3-line flight rows — selection is a soft fill, no left strip */
.cp-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 0 6px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: var(--s-ink-3);
}
.cp-sec-link {
  appearance: none;
  background: none;
  border: 0;
  cursor: pointer;
  font-size: 11.5px;
  font-weight: 450;
  text-transform: none;
  letter-spacing: 0;
  color: var(--s-ink-3);
}
.cp-sec-link:hover { color: var(--s-ink-1); }
.cp-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 11px 10px;
  margin: 0 -10px;
  border-bottom: 1px solid var(--s-line);
  cursor: pointer;
  transition: background 110ms ease;
}
.cp-row:hover { background: var(--s-hover); }
.cp-row.selected { background: var(--s-selected); }
.cp-row-cancelled { opacity: 0.62; }
.cp-row-cancelled:hover, .cp-row-cancelled.selected { opacity: 1; }
.cp-row-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.cp-row-title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 550;
  letter-spacing: -0.01em;
  color: var(--s-ink-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-row-times {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
  font-family: var(--s-mono);
  font-size: 11px;
  color: var(--s-ink-3);
  font-variant-numeric: tabular-nums;
}
.cp-row-excerpt {
  padding-left: 14px;
  font-size: 12px;
  line-height: 1.48;
  color: var(--s-ink-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.cp-row-excerpt-err { color: var(--s-err); }
.cp-row-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding-left: 14px;
  font-size: 11px;
  color: var(--s-ink-3);
}
.cp-preview-strip {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  padding-bottom: 4px;
}
.cp-preview-chip {
  appearance: none;
  flex: 0 0 210px;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 12px;
  border: 1px solid var(--s-line);
  border-radius: 6px;
  background: var(--s-sheet);
  transition: border-color 120ms ease, background 120ms ease;
}
.cp-preview-chip:hover { border-color: var(--s-line-hover); background: var(--s-hover); }
.cp-preview-chip.selected { border-color: var(--s-accent-line); background: var(--s-selected); }
.cp-preview-chip-title {
  font-size: 12.5px;
  font-weight: 550;
  color: var(--s-ink-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cp-insp-head {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--s-line);
}
.cp-insp-title {
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.35;
  color: var(--s-ink-1);
}
.cp-insp-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cp-insp-label {
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--s-ink-3);
}

/* ───────────── Unified Control Plane ───────────── */
.cp-sticky {
  position: sticky;
  top: 0;
  z-index: 5;
  margin: -12px -16px 0;
  padding: 10px 16px 0;
  background: color-mix(in srgb, var(--s-bg) 92%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
}
.cp-sticky .tabbar { margin-top: 6px; }
.cp-sticky .tabs {
  gap: 16px;
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 18px), transparent);
  mask-image: linear-gradient(to right, #000 calc(100% - 18px), transparent);
  padding-right: 18px;
}
.tab { position: relative; }
.tab.active { border-bottom-color: var(--s-ink-1); }
.tab-dot {
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--s-accent);
  flex-shrink: 0;
  align-self: center;
}
.tab-dot-run { background: var(--s-run); }
.tab-dot-ok { background: var(--s-ok); }
.tab-num-hot { color: var(--s-accent); }
.tab.active .tab-num-hot { color: var(--s-accent); }
.brand .title { font-size: 13px; }
.brand-sep { width: 1px; height: 12px; background: var(--s-line-strong); }

@media (prefers-reduced-motion: reduce) {
  .dot-live::after, .btn-spin, .brief, .viewport-pin { animation: none !important; }
  .seg-btn::after, .flight-dock::before, .chev, .compare-grip { transition: none !important; }
}

@media (max-width: 520px) {
  .ledger-head-flights, .ledger-row-flights {
    grid-template-columns: minmax(90px, 1.3fr) 68px 42px minmax(0, 1fr);
  }
  .hide-narrow { display: none; }
  .label-wide { display: none; }
  .btn:has(.label-wide) { width: 25px; padding: 0; }
  /* Identity gets its own row instead of being squeezed out by status and actions. */
  .flight-head { flex-wrap: wrap; row-gap: 2px; }
  .flight-head .head-left { flex: 1 1 100%; }
  .flight-head .head-right { margin-left: auto; }
  .flight-head .head-right .seg { max-width: calc(100vw - 72px); }
  .shell { padding: 12px 12px 20px; }
  .cp-sticky { margin: -12px -12px 0; padding: 10px 12px 0; }
  .tabbar { flex-wrap: wrap; row-gap: 0; }
  .tabbar .subfilters { order: 2; width: 100%; padding: 6px 0; border-top: 1px solid var(--s-line); }
  .ledger-row-radar { grid-template-columns: minmax(0, 1fr) 40px; }
  .ledger-row-radar > .row-sub { display: none; }
  .ledger-row-radar > .radar-row-main { order: 3; grid-column: 1 / -1; padding-left: 28px; }
  .host-tag, .branch-tag { max-width: 110px; }
  .room-msg-actions { opacity: 1; }
  .decision { padding: 9px 10px 10px 12px; }
  .opt-btn { flex: 1 1 auto; justify-content: flex-start; }
  .lease-strip .lease-sep { display: none; }
}
`;

function wrapHtml(title: string, scriptCode: string, appCss = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>${pruneCss(SHARED_CSS, scriptCode)}${appCss}</style>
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
const radarJs = await bundleScript("radar-client.ts");
const roomsJs = await bundleScript("rooms-client.ts");
const viewportJs = await bundleScript("viewport-client.ts");
const decisionJs = await bundleScript("decision-client.ts");
const boardJs = await bundleScript("board-client.ts");

const flightTailHtml = wrapHtml("Scout Flight Tail", flightTailJs, `
/* Give the task title the remaining width instead of truncating every label. */
.flight-head .agent-chip { min-width: 0; flex-shrink: 1; }
.flight-head .host-chip, .flight-head [data-head-harness] { flex-shrink: 0; max-width: 18vw; }
@media (min-width: 521px) and (max-width: 660px) {
  .btn-follow .label-wide { display: none; }
  .btn.btn-follow { width: 25px; padding: 0; }
}
`);
const artifactsHtml = wrapHtml("Scout MCP", artifactsJs);
const showPreviewHtml = wrapHtml("Scout Show Preview", showPreviewJs);
const radarHtml = wrapHtml("Scout Radar & Mesh", radarJs, `
.brief .tail-kind { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.brief summary { cursor: pointer; color: var(--s-ink-2); }
.brief summary:hover { color: var(--s-ink-1); }
`);
const roomsHtml = wrapHtml("Scout Rooms & Inbox", roomsJs);
const viewportHtml = wrapHtml("Scout Computer Viewport", viewportJs);
const decisionHtml = wrapHtml("Scout Operator Decisions", decisionJs);
const boardHtml = wrapHtml("Scout Board", boardJs, readFileSync(resolve(dir, "board.css"), "utf8"));

const htmlDir = resolve(dir, "html");
mkdirSync(htmlDir, { recursive: true });

const apps = [
  ["flight-tail.html", flightTailHtml],
  ["artifacts.html", artifactsHtml],
  ["show-preview.html", showPreviewHtml],
  ["radar.html", radarHtml],
  ["rooms.html", roomsHtml],
  ["viewport.html", viewportHtml],
  ["decision.html", decisionHtml],
  ["board.html", boardHtml],
] as const;

const manifest: Record<string, string> = {};
for (const [fileName, html] of apps) {
  writeFileSync(resolve(htmlDir, fileName), html, "utf8");
  manifest[fileName] = createHash("sha256").update(html, "utf8").digest("hex");
}

writeFileSync(resolve(htmlDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

console.log(
  `Bundled Scout MCP Apps into ${htmlDir}: ${apps.map(([fileName, html]) => `${fileName}=${html.length}B`).join(", ")}`,
);
