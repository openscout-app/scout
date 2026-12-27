/**
 * Dedicated styles for the zero-inference Scout Control Plane MCP App
 * (`ui://scout/artifacts.html`), layered on top of `card-css.ts` and
 * tree-shaken by `prune-css.ts` during `build-apps.ts`.
 *
 * The page writes its surface to `<html data-view>`, and sets `data-pane` on the
 * two that fill the viewport:
 * - `inline`: a chat card that grows with its content and never scrolls
 * - `pane`: a side pane; the header and footer stay, the list scrolls
 * - `wide`: a full page; one header row, and an open row's detail sits beside the list
 *
 * Only whole-pixel sizes and the weights 400, 500 and 600. Colour marks state:
 * amber for what waits on the operator, green for work running, red for errors.
 */
export function controlPlaneCss(): string {
  return `
.cp{display:flex;flex-direction:column;min-width:0;--bh:28px}
.cp button,.cp select{font:inherit;color:inherit}
.cp button{cursor:pointer}
.cp button:focus-visible,.cp select:focus-visible{outline:2px solid var(--c-muted);outline-offset:-2px}
.cp-top{display:flex;flex-wrap:wrap;align-items:center;flex:none;border-bottom:1px solid var(--c-line)}
.cp-brand{display:flex;align-items:center;gap:7px;min-height:32px;font-weight:600}
.cp-status{display:flex;align-items:center;gap:4px;margin-left:auto;font:11px var(--mono);color:var(--c-muted);white-space:nowrap}
.cp-icon{display:grid;place-items:center;width:28px;height:28px;margin-right:-4px;padding:0;border:0;border-radius:6px;background:none}
.cp-icon:hover{background:var(--c-hover)}
.cp-icon svg{width:14px;height:14px}
.cp-nav{order:1;display:flex;width:100%;margin:0 -7px -1px}
.cp-nav .cp-tab{padding:7px 7px 8px;border:0;border-bottom:2px solid transparent;background:none;font-size:12px;line-height:16px;color:var(--c-muted);white-space:nowrap}
.cp-nav .cp-tab:hover{color:var(--c-ink)}
.cp-nav .cp-tab[aria-current]{border-color:var(--c-ink);color:var(--c-ink);font-weight:500}
.cp-tab b{margin-left:4px;font:11px var(--mono);color:var(--c-muted)}
.cp b.cp-warn{color:var(--c-warn);font-weight:600}
.cp b.cp-zero{color:var(--c-muted);font-weight:400}
.cp-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin:10px 0 6px}
.cp-bar .c-tabs{margin:0;flex-wrap:nowrap}
.cp .c-tab{padding:3px 8px;font-size:12px}
.cp-bar select{flex:1 1 92px;max-width:168px;min-width:0;min-height:28px;padding:0 6px;border:1px solid var(--c-line2);border-radius:var(--br);background:var(--c-bg);font-size:12px}
.cp-tiles{display:grid;grid-template-columns:repeat(3,minmax(max-content,4fr)) minmax(max-content,6fr);margin:10px 0 2px;border:1px solid var(--c-line2);border-radius:var(--br);overflow:hidden}
.cp .cp-tile{padding:8px;border:0;border-left:1px solid var(--c-line);background:none;text-align:left;font-size:12px;line-height:16px;color:var(--c-muted);white-space:nowrap}
.cp .cp-tile:first-child{border-left:0}
.cp .cp-tile:hover{background:var(--c-hover)}
.cp-tile span{display:block}
.cp-tile b{font-size:18px;line-height:24px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--c-ink)}
.cp-tile i{margin-left:6px;font-style:normal;color:var(--c-warn)}
.cp .c-grp{margin:12px 0 2px;font-weight:500}
.cp .c-grp span{font-weight:400;color:var(--c-muted)}
.cp-row{display:grid;grid-template-columns:10px minmax(0,1fr) auto;gap:0 9px;align-items:start;width:100%;padding:6px 0;border:0;border-top:1px solid var(--c-line);background:none;text-align:left}
.cp-row.cp-coined{grid-template-columns:16px minmax(0,1fr) auto;gap:0 10px}
.cp-row .l-coin{margin-top:2px}
.c-grp+.cp-row{border-top-color:transparent}
button.cp-row:hover{background:var(--c-hover);box-shadow:-6px 0 0 var(--c-hover),6px 0 0 var(--c-hover);border-radius:4px}
.cp-row .c-dot{margin-top:6px}
.cp-main{display:flex;flex-direction:column;min-width:0}
.cp-t{overflow:hidden;font-size:13px;line-height:18px;text-overflow:ellipsis;white-space:nowrap}
.cp-m{overflow:hidden;font-size:12px;line-height:16px;color:var(--c-muted);text-overflow:ellipsis;white-space:nowrap}
.cp-m b{font-weight:400;color:var(--c-ink)}
.cp-msg .cp-m b{font-weight:500}
.cp-d{margin-top:2px;white-space:pre-line;font-size:12px;line-height:16px;overflow-wrap:anywhere}
.cp-age{font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;color:var(--c-muted)}
.cp-new{min-width:18px;padding:0 5px;border-radius:9px;background:var(--c-warn);font:600 11px/18px var(--mono);text-align:center;color:var(--c-bg)}
.cp-msg .cp-m{order:-1}
.cp-msg .cp-t,.cp-ask .cp-t{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;white-space:normal;overflow-wrap:anywhere}
.cp-msg .cp-t,.cp-quiet .cp-t{color:var(--c-muted)}
.cp-row[aria-expanded=true] .cp-t{color:var(--c-ink);font-weight:500}
html:not([data-view=wide]) .cp-row[aria-expanded=true] .cp-t{display:block;white-space:pre-line;overflow-wrap:anywhere}
.cp .cp-msg .cp-t{font-weight:400}
.cp-step{padding:3px 0;border:0}
.cp-step .cp-t{font:11px/18px var(--mono)}
.cp-under{padding:0 0 12px 16px}
.cp p{margin:4px 0 8px;font-size:12px;line-height:18px;color:var(--c-muted);overflow-wrap:anywhere}
.cp p.cp-full{color:var(--c-ink);white-space:pre-wrap}
.cp p.cp-gap{margin:10px 0 0;white-space:pre-line}
.cp .c-kv{margin:4px 0 0;font-size:12px;line-height:18px}
.cp .c-kv dd{white-space:pre-line}
.cp .c-opts{margin:6px 0 0;padding-left:18px;font-size:12px;line-height:18px}
.cp .c-opts li{margin:0 0 6px}
.cp .c-opts li span{display:block}
.cp-acts{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.cp .c-btn{font-size:12px}
.cp .c-btn.pri{color:var(--c-bg)}
.cp .c-build{font-size:11px}
.cp .c-ft{flex:none}
.cp .c-more{margin:0;padding:8px 0 0}
.cp .c-empty{margin:0;border:0}
.cp-wait{animation:cp-late .2s step-end backwards}
@keyframes cp-late{from{opacity:0}}
[data-pane] .card{padding:0}
[data-pane] .cp{height:100vh;--edge:max(16px,(100vw - 1000px)/2)}
[data-pane] .cp-top{padding:4px var(--edge) 0}
[data-pane] .cp-body{flex:1;min-height:0;padding:0 var(--edge) 16px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}
[data-pane] .c-ft{margin:0;padding:8px var(--edge);border-top:1px solid var(--c-line)}
[data-view=wide] .cp-top{padding-block:0;gap:20px}
[data-view=wide] .cp-nav{order:0;width:auto;margin:0 0 -1px}
[data-view=wide] .cp-status{order:1}
[data-view=wide] .cp-nav .cp-tab{padding:16px 9px 14px;font-size:13px}
[data-view=wide] .cp-tiles{margin-top:16px}
[data-view=wide] .cp .cp-tile{padding:10px 14px}
[data-view=wide] .cp-cols{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:32px}
[data-view=wide] .cp-split{display:grid;grid-template-columns:minmax(0,1fr) 400px;gap:28px;align-items:start}
[data-view=wide] .cp-row[aria-expanded=true]{background:var(--c-hover);box-shadow:-6px 0 0 var(--c-hover),6px 0 0 var(--c-hover)}
.cp aside{position:sticky;top:12px;max-height:calc(100vh - 130px);overflow-y:auto;margin-top:12px;padding:14px 16px 16px;border:1px solid var(--c-line2);border-radius:var(--br)}
.cp aside h2{margin:0 0 8px;font-size:14px;line-height:20px;font-weight:600;overflow-wrap:anywhere}
@media (prefers-reduced-motion:no-preference){
.cp-icon[aria-busy=true] svg{animation:cp-turn .9s linear infinite}
@keyframes cp-turn{to{transform:rotate(1turn)}}
}
@media (pointer:coarse){.cp{--bh:40px}.cp-row{padding:10px 0}.cp-icon{width:40px;height:40px}}
`;
}
