/**
 * Shared styles for Scout's standard Permission & Decision card across
 * `decision.html`, `artifacts.html`, and `view.html`.
 */
export function permissionCardCss(): string {
  return `
.sp-wrap{position:relative;min-width:0}
.sp-wrap[data-live="1"]>.sp-card{display:none}
.sp-embed{display:none;width:100%;border:0;border-radius:7px;background:transparent}
.sp-wrap[data-live="1"]>.sp-embed{display:block}
.sp-card{display:flex;flex-direction:column;min-width:0;border:1px solid color-mix(in srgb,var(--c-warn) 46%,var(--c-line));border-radius:7px;background:var(--c-bg);overflow:hidden;font-size:12.5px}
.sp-card[data-settled="1"]{border-color:var(--c-line)}
.sp-card[data-kind="decision"]{border-color:var(--c-line2)}
.sp-head{display:flex;align-items:center;gap:6px;min-width:0;padding:6px 10px;border-bottom:1px solid color-mix(in srgb,var(--c-warn) 28%,var(--c-line));background:color-mix(in srgb,var(--c-warn) 9%,var(--c-bg))}
.sp-card[data-settled="1"] .sp-head,.sp-card[data-kind="decision"] .sp-head{border-bottom-color:var(--c-line);background:color-mix(in srgb,var(--c-ink) 3%,var(--c-bg))}
.sp-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--c-warn)}
.sp-card[data-settled="1"] .sp-dot{background:var(--c-ok)}
.sp-card[data-kind="decision"] .sp-dot{background:var(--c-ink);opacity:.65}
.sp-label{flex:none;color:var(--c-warn);font:600 11px/1.2 var(--mono);white-space:nowrap}
.sp-card[data-settled="1"] .sp-label,.sp-card[data-kind="decision"] .sp-label{color:var(--c-muted)}
.sp-reason{flex:1 1 auto;min-width:0;overflow:hidden;color:var(--c-ink);font:500 12px/1.3 var(--sans);text-overflow:ellipsis;white-space:nowrap}
.sp-where{flex:0 1 auto;max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--c-muted);font-size:11px}
.sp-body{display:flex;flex-direction:column;gap:6px;padding:7px 10px;min-width:0}
.sp-ctx{font-size:11.5px;line-height:1.45;color:var(--c-muted);overflow-wrap:anywhere}
.sp-cmd{display:grid;min-width:0;margin:0;overflow:hidden;border:1px solid var(--c-line);border-radius:5px;background:color-mix(in srgb,var(--c-ink) 3%,transparent)}
.sp-cmd-hd{display:flex;align-items:center;gap:6px;height:22px;padding:0 4px 0 8px;border-bottom:1px solid var(--c-line);font:11px/1 var(--mono);color:var(--c-muted)}
.sp-cmd-cwd{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sp-cmd-copy,.sp-cmd-more{flex:none;padding:1px 6px;border:0;border-radius:4px;background:none;color:var(--c-muted);font:11px/18px var(--sans);cursor:pointer}
.sp-cmd-copy:hover,.sp-cmd-more:hover{color:var(--c-ink);background:var(--c-hover)}
.sp-cmd-more{justify-self:start;margin:0 0 4px 4px}
.sp-cmd-body{margin:0;padding:6px 8px;max-height:190px;overflow:auto;font:11.5px/1.5 var(--mono);color:color-mix(in srgb,var(--c-ink) 86%,var(--c-muted));white-space:pre-wrap;overflow-wrap:anywhere;scrollbar-width:thin}
.sp-cmd-body code{font:inherit}
.sp-line{display:block;min-height:1.5em}
.sp-cmd[data-shell="1"] .sp-line:first-child::before{content:"$ ";color:var(--c-muted);user-select:none}
.sp-line[data-doc="1"]{margin-inline:-8px;padding-inline:16px 8px;background:color-mix(in srgb,var(--c-ink) 4%,transparent);color:var(--c-muted)}
.sp-t[data-k="prog"]{color:var(--c-ink);font-weight:600}
.sp-t[data-k="flag"]{color:color-mix(in srgb,var(--c-warn) 78%,var(--c-muted))}
.sp-t[data-k="str"]{color:color-mix(in srgb,#3b82f6 80%,var(--c-ink))}
.sp-t[data-k="var"]{color:color-mix(in srgb,var(--c-ok) 80%,var(--c-ink))}
.sp-t[data-k="op"]{color:var(--c-muted)}
.sp-fields{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 8px;margin:0;padding:6px 8px;font:11.5px/1.45 var(--mono)}
.sp-fields dt{color:var(--c-muted)}
.sp-fields dd{margin:0;color:var(--c-ink);overflow-wrap:anywhere}
.sp-scope,.sp-ans span{font-size:11px;color:var(--c-muted)}
.sp-ans{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--c-ink)}
.sp-bar{display:flex;flex-direction:column;gap:5px;padding:6px 10px;border-top:1px solid var(--c-line);background:color-mix(in srgb,var(--c-ink) 2.5%,transparent)}
.sp-acts{display:flex;flex-wrap:wrap;align-items:center;gap:5px 6px}
.sp-acts[data-stack="1"]{display:grid;grid-template-columns:minmax(0,1fr);gap:4px}
.sp-btn,.sp-deny{display:inline-flex;align-items:center;gap:6px;min-height:26px;padding:3px 9px;border-radius:5px;font:500 12px/1.25 var(--sans);text-align:left;cursor:pointer;max-width:100%}
.sp-acts[data-stack="1"] :is(.sp-btn,.sp-deny){width:100%;padding:4px 8px}
.sp-btn{border:1px solid var(--c-line2);background:transparent;color:var(--c-ink)}
.sp-btn:hover:not(:disabled){background:var(--c-hover)}
.sp-btn[data-pri="1"]{border-color:color-mix(in srgb,var(--c-warn) 55%,var(--c-line));background:color-mix(in srgb,var(--c-warn) 11%,transparent);color:var(--c-warn)}
.sp-btn[data-pri="1"]:hover:not(:disabled){background:color-mix(in srgb,var(--c-warn) 18%,transparent)}
.sp-card[data-kind="decision"] .sp-btn[data-pri="1"]{border-color:transparent;background:var(--c-ink);color:var(--c-bg)}
.sp-deny{border:1px solid transparent;background:transparent;color:var(--c-muted)}
.sp-acts[data-stack="1"] .sp-deny{border-color:var(--c-line)}
.sp-deny:hover:not(:disabled){color:var(--c-bad);background:color-mix(in srgb,var(--c-bad) 8%,transparent)}
.sp-opt-txt{display:flex;flex-direction:column;min-width:0;flex:1 1 auto}
.sp-opt-sub{font-size:11px;font-weight:400;color:var(--c-muted);overflow-wrap:anywhere}
.sp-kbd{flex:none;display:inline-grid;place-items:center;min-width:16px;height:16px;padding:0 4px;border:1px solid var(--c-line2);border-radius:3px;font:500 10px/1 var(--mono);color:var(--c-muted)}
.sp-btn[data-pri="1"] .sp-kbd{border-color:color-mix(in srgb,currentColor 32%,transparent);color:currentColor}
.sp-meta-row{display:flex;align-items:center;gap:10px;min-height:18px;font-size:11px;color:var(--c-muted)}
.sp-status{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sp-link{flex:none;padding:0;border:0;background:none;color:var(--c-muted);font:11px/1.2 var(--sans);cursor:pointer;white-space:nowrap}
.sp-link:hover{color:var(--c-ink);text-decoration:underline}
`.trim();
}
