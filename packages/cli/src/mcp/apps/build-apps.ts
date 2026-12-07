#!/usr/bin/env bun
/**
 * Bundles all Scout MCP App clients (`flight-tail`, `artifacts`, `show-preview`,
 * `radar`, `rooms`, `viewport`, `decision`) with `@modelcontextprotocol/ext-apps`
 * into self-contained single-file HTML strings exported from `generated-apps.ts`
 * for `ui://scout/*` resources.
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
  --s-bg: var(--color-background-primary, #0b0b0d);
  --s-sheet: var(--color-background-secondary, #121215);
  --s-surface: #17171b;
  --s-hover: rgba(255, 255, 255, 0.032);
  --s-selected: rgba(255, 255, 255, 0.055);
  --s-line: var(--color-border-secondary, rgba(255, 255, 255, 0.078));
  --s-line-strong: var(--color-border-primary, rgba(255, 255, 255, 0.14));
  --s-line-hover: rgba(255, 255, 255, 0.22);
  --s-ink-1: var(--color-text-primary, #f2f2ef);
  --s-ink-2: var(--color-text-secondary, #a2a2aa);
  --s-ink-3: var(--color-text-tertiary, #777781);
  --s-accent: #d9a055;
  --s-ok: #4eb87a;
  --s-run: #d9a055;
  --s-warn: #d9a055;
  --s-err: #d17474;
  --s-accent-wash: rgba(217, 160, 85, 0.12);
  --s-accent-line: rgba(217, 160, 85, 0.42);
  --s-err-wash: rgba(209, 116, 116, 0.07);
  --s-sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif);
  --s-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, monospace;
}
:root[data-theme="light"] {
  --s-bg: #f6f6f4;
  --s-sheet: #ffffff;
  --s-surface: #f1f1ee;
  --s-hover: rgba(0, 0, 0, 0.03);
  --s-selected: rgba(0, 0, 0, 0.055);
  --s-line: rgba(0, 0, 0, 0.09);
  --s-line-strong: rgba(0, 0, 0, 0.16);
  --s-line-hover: rgba(0, 0, 0, 0.24);
  --s-ink-1: #18181b;
  --s-ink-2: #52525b;
  --s-ink-3: #71717a;
  --s-accent: #b67628;
  --s-ok: #2e8b57;
  --s-run: #b67628;
  --s-warn: #b67628;
  --s-err: #c24141;
  --s-accent-wash: rgba(182, 118, 40, 0.1);
  --s-accent-line: rgba(182, 118, 40, 0.4);
  --s-err-wash: rgba(194, 65, 65, 0.06);
}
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

/* Radar, Rooms, Viewport, Atlas & Before/After additions */
.ledger-row-radar {
  grid-template-columns: minmax(110px, 1.15fr) minmax(0, 1.8fr) 52px;
}
.room-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 320px;
  overflow-y: auto;
}
.room-msg {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 9px;
  border: 1px solid var(--s-line);
  border-radius: 5px;
  background: var(--s-bg);
}
.room-msg.selected {
  border-color: var(--s-accent-line);
  background: var(--s-accent-wash);
}
.room-msg-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.viewport-frame {
  position: relative;
  display: inline-block;
  max-width: 100%;
  border-radius: 5px;
  overflow: hidden;
  border: 1px solid var(--s-line-strong);
  background: var(--s-bg);
  cursor: crosshair;
}
.viewport-img {
  display: block;
  max-width: 100%;
  max-height: 360px;
  object-fit: contain;
}
.viewport-pin {
  position: absolute;
  width: 16px;
  height: 16px;
  margin-left: -8px;
  margin-top: -8px;
  border-radius: 999px;
  border: 2px solid var(--s-accent);
  background: rgba(217, 160, 85, 0.28);
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.65);
  pointer-events: none;
}
.stage-canvas, .arc-canvas {
  border: 1px solid var(--s-line);
  border-radius: 5px;
  background: var(--s-bg);
  overflow: hidden;
}
.compare-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.compare-stage {
  position: relative;
  width: 100%;
  border-radius: 5px;
  overflow: hidden;
  border: 1px solid var(--s-line-strong);
  background: var(--s-bg);
  user-select: none;
}
.compare-img {
  display: block;
  width: 100%;
  max-height: 340px;
  object-fit: contain;
}
.compare-before {
  position: absolute;
  inset: 0;
}
.compare-divider {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: var(--s-accent);
  pointer-events: none;
}
.compare-badge {
  position: absolute;
  top: 8px;
  padding: 2px 6px;
  border-radius: 4px;
  font-family: var(--s-mono);
  font-size: 10px;
  color: var(--s-ink-1);
  background: rgba(11, 11, 13, 0.72);
  border: 1px solid var(--s-line-strong);
  pointer-events: none;
}
.compare-badge-l { left: 8px; }
.compare-badge-r { right: 8px; }
.compare-slider {
  width: 100%;
  accent-color: var(--s-accent);
  cursor: ew-resize;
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
const radarJs = await bundleScript("radar-client.ts");
const roomsJs = await bundleScript("rooms-client.ts");
const viewportJs = await bundleScript("viewport-client.ts");
const decisionJs = await bundleScript("decision-client.ts");

const flightTailHtml = wrapHtml("Scout Flight Tail", flightTailJs);
const artifactsHtml = wrapHtml("Scout Control Plane", artifactsJs);
const showPreviewHtml = wrapHtml("Scout Show Preview", showPreviewJs);
const radarHtml = wrapHtml("Scout Radar & Mesh", radarJs);
const roomsHtml = wrapHtml("Scout Rooms & Inbox", roomsJs);
const viewportHtml = wrapHtml("Scout Computer Viewport", viewportJs);
const decisionHtml = wrapHtml("Scout Operator Decisions", decisionJs);

const out = `// Auto-generated by src/mcp/apps/build-apps.ts — do not edit by hand.
export const SCOUT_FLIGHT_TAIL_APP_HTML = ${JSON.stringify(flightTailHtml)};
export const SCOUT_ARTIFACTS_APP_HTML = ${JSON.stringify(artifactsHtml)};
export const SCOUT_SHOW_PREVIEW_APP_HTML = ${JSON.stringify(showPreviewHtml)};
export const SCOUT_RADAR_APP_HTML = ${JSON.stringify(radarHtml)};
export const SCOUT_ROOMS_APP_HTML = ${JSON.stringify(roomsHtml)};
export const SCOUT_VIEWPORT_APP_HTML = ${JSON.stringify(viewportHtml)};
export const SCOUT_DECISION_APP_HTML = ${JSON.stringify(decisionHtml)};
`;

writeFileSync(resolve(dir, "generated-apps.ts"), out, "utf8");
console.log(
  `Bundled Scout MCP Apps: flight-tail=${flightTailHtml.length}B, artifacts=${artifactsHtml.length}B, show-preview=${showPreviewHtml.length}B, radar=${radarHtml.length}B, rooms=${roomsHtml.length}B, viewport=${viewportHtml.length}B, decision=${decisionHtml.length}B`,
);
