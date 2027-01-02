/**
 * Dedicated styles for the zero-inference Scout Control Plane MCP App
 * (`ui://scout/artifacts.html`), layered on top of `card-css.ts` and
 * tree-shaken by `prune-css.ts` during `build-apps.ts`.
 */
export function controlPlaneCss(): string {
  return `
.cp{display:flex;flex-direction:column;min-width:0}
.cp :is(button,select){font:inherit;color:inherit}
.cp button{cursor:pointer}
.cp :is(button,select):focus-visible{outline:2px solid var(--c-muted);outline-offset:-2px}
.cp-top{display:flex;flex-wrap:wrap;align-items:center;gap:0 10px;min-height:30px;flex:none;border-bottom:1px solid var(--c-line)}
.cp-brand{display:flex;align-items:center;gap:8px;height:30px;font-size:13px;font-weight:500}
.cp-status{display:flex;align-items:center;gap:6px;margin-left:auto;font-size:12px;color:var(--c-muted);white-space:nowrap}
.cp-icon{display:grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:5px;background:none;color:var(--c-muted)}
.cp-icon:hover{background:var(--c-hover);color:var(--c-ink)}
.cp-icon svg{width:13px;height:13px}
.cp-open{display:inline-flex;align-items:center;gap:2px;height:24px;padding:0 2px;border:0;background:none;font-size:12px;color:var(--c-muted)}
.cp-open:hover{color:var(--c-ink)}
.cp-open .l-go{width:7px;height:7px;margin-left:2px;fill:none;stroke:currentColor;stroke-width:1.2}
.cp-nav{display:flex;align-items:center;margin:0 0 -1px 2px}
.cp-tab{height:30px;padding:0 7px;border:0;border-bottom:1.5px solid transparent;background:none;font-size:12px;line-height:28px;color:var(--c-muted);white-space:nowrap}
.cp-tab:hover{color:var(--c-ink)}
.cp-tab[aria-current]{border-color:var(--c-ink);color:var(--c-ink);font-weight:500}
.cp-tab b{margin-left:4px;font-size:11px;font-weight:500;color:var(--c-muted)}
.cp b.cp-warn{color:var(--c-warn);font-weight:600}
.cp b.cp-zero{color:var(--c-muted);font-weight:400}
.cp-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin:6px 0 4px}
.cp-bar .c-tabs{margin:0;flex-wrap:nowrap}
.cp .c-tab{padding:2px 8px}
.cp-bar select{flex:1 1 92px;max-width:168px;min-width:0;min-height:26px;padding:0 6px;border:1px solid var(--c-line2);border-radius:var(--br);background:var(--c-bg);font-size:12px}
.cp-tiles{display:inline-flex;flex-wrap:wrap;align-items:center;width:max-content;max-width:100%;margin:6px 0 2px;border:1px solid var(--c-line);border-radius:var(--br);overflow:hidden}
.cp-tile{display:inline-flex;align-items:baseline;gap:5px;min-height:24px;padding:2px 9px;border:0;border-left:1px solid var(--c-line);background:none;text-align:left;font-size:12px;line-height:18px;color:var(--c-muted);white-space:nowrap}
.cp-tile:first-child{border-left:0}
.cp-tile:hover{background:var(--c-hover)}
.cp-tile b{font-size:12px;font-weight:600;color:var(--c-ink)}
.cp-tile i{font-style:normal;color:var(--c-warn)}
.cp .c-grp{margin:6px 0 1px}
.cp-row{display:grid;grid-template-columns:10px minmax(0,1fr) auto;gap:0 9px;align-items:center;width:100%;min-height:30px;padding:3px 0;border:0;border-top:1px solid var(--c-line);background:none;text-align:left}
.cp-coined{grid-template-columns:16px minmax(0,1fr) auto;gap:0 10px}
.c-grp+.cp-row{border-top-color:transparent}
button.cp-row:hover{background:var(--c-hover);box-shadow:-6px 0 0 var(--c-hover),6px 0 0 var(--c-hover);border-radius:4px}
.cp-main{display:flex;align-items:baseline;gap:8px;min-width:0}
.cp-t{min-width:0;overflow:hidden;font-size:13px;line-height:18px;text-overflow:ellipsis;white-space:nowrap}
.cp-m{margin-left:auto;flex:0 1 auto;max-width:46%;overflow:hidden;font-size:12px;line-height:16px;color:var(--c-muted);text-overflow:ellipsis;white-space:nowrap}
.cp-2{align-items:start;padding:5px 0}
.cp-2 .cp-main{flex-direction:column;align-items:stretch;gap:0}
.cp-2 .cp-m{margin-left:0;max-width:none}
.cp-2 .l-coin{margin-top:1px}
.cp-2 .c-dot{margin-top:6px}
.cp-m b{font-weight:400;color:var(--c-ink)}
.cp-msg .cp-m b{font-weight:500}
.cp-d{margin-top:2px;white-space:pre-line;font-size:12px;line-height:16px;overflow-wrap:anywhere}
.cp-age{font-size:12px;line-height:18px;color:var(--c-muted)}
.cp-new{min-width:18px;padding:0 5px;border-radius:9px;background:var(--c-warn);font:600 11px/18px var(--mono);text-align:center;color:var(--c-bg)}
.cp-msg .cp-m{order:-1}
:is(.cp-msg,.cp-ask) .cp-t{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;white-space:normal;overflow-wrap:anywhere}
:is(.cp-msg,.cp-quiet) .cp-t{color:var(--c-muted);font-weight:400}
.cp-row[aria-expanded=true] .cp-t{color:var(--c-ink);font-weight:500}
html:not([data-view=wide]) .cp-row[aria-expanded=true] .cp-t{display:block;white-space:pre-line;overflow-wrap:anywhere}
.cp-step{min-height:22px;padding:2px 0;border:0}
.cp-step .cp-t{font:11px/18px var(--mono)}
.cp-under{padding:0 0 10px 26px}
.cp p{margin:4px 0 8px;font-size:12px;line-height:18px;color:var(--c-muted);overflow-wrap:anywhere}
.cp p.cp-full{color:var(--c-ink);white-space:pre-wrap}
.cp p.cp-gap{margin:8px 0 0;white-space:pre-line}
.cp .c-kv{margin:4px 0 0;line-height:18px}
.cp .c-kv dd{white-space:pre-line}
.cp .c-opts{margin:6px 0 0;padding-left:18px;line-height:18px}
.cp .c-opts li{margin:0 0 6px}
.cp .c-opts li span{display:block}
.cp-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.cp .c-ft{flex:none}
.cp .c-more{margin:0;padding:6px 0 0}
.cp-wait{animation:cp-late .2s step-end backwards}
@keyframes cp-late{from{opacity:0}}
[data-pane] .card{padding:0;max-width:none;width:100%;height:100vh;display:flex;flex-direction:column;--edge:max(20px,(100% - 1280px)/2)}
[data-pane] .cp{flex:1;min-height:0;width:100%}
[data-pane] .c-link-fallback{flex:none;max-height:35vh;overflow-y:auto;padding:8px var(--edge);border-top:1px solid var(--c-line)}
[data-pane] .cp-top{padding:4px var(--edge) 0}
[data-pane] .cp-body{flex:1;min-height:0;padding:0 var(--edge) 20px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
[data-pane] .c-ft{margin:0;padding:8px var(--edge);border-top:1px solid var(--c-line)}
[data-view=wide] .cp-top{padding-block:0;gap:16px}
[data-view=wide] .cp-tab{height:40px;padding:0 10px;font-size:13px}
[data-view=wide] .cp-bar{margin:10px 0 6px}
[data-view=wide] .cp-tiles{margin-top:12px}
[data-view=wide] .cp-tile{min-height:32px;padding:6px 14px}
[data-view=wide] .cp-row{min-height:34px;padding:4px 0}
[data-view=wide] .cp-2{padding:6px 0}
[data-view=wide] .cp-main{gap:12px}
[data-view=wide] .cp-m{max-width:52%}
[data-view=wide] .cp-cols{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:32px}
[data-view=wide] .cp-split{display:grid;grid-template-columns:minmax(0,1fr) minmax(360px,420px);gap:32px;align-items:start}
[data-view=wide] .cp-row[aria-expanded=true]{background:var(--c-hover);box-shadow:-6px 0 0 var(--c-hover),6px 0 0 var(--c-hover)}
.cp aside{position:sticky;top:12px;max-height:calc(100vh - 130px);overflow-y:auto;margin-top:12px;padding:14px 16px 16px;border:1px solid var(--c-line2);border-radius:var(--br)}
.cp aside.cp-aside-bare{padding:0;border:0;background:none}
.cp-under-bare{padding:4px 0 8px}
.cp aside h2{margin:0 0 8px;font-size:14px;line-height:20px;font-weight:600;overflow-wrap:anywhere}
@media (max-width:460px){.cp-nav{order:1;width:100%;margin:0 -7px -1px}.cp-row{align-items:start;padding:5px 0}.cp-main{flex-direction:column;gap:0}.cp-m{margin-left:0;max-width:none}.cp-row .l-coin{margin-top:1px}.cp-row .c-dot{margin-top:6px}}
@media (prefers-reduced-motion:no-preference){.cp-icon[aria-busy=true] svg{animation:cp-turn .9s linear infinite}@keyframes cp-turn{to{transform:rotate(1turn)}}}
@media (pointer:coarse){.cp-row{padding:8px 0}.cp-icon{width:36px;height:36px}}
`;
}
