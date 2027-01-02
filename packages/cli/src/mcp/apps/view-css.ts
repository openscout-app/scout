/**
 * Additions layered on top of `cardCss() + ledgerCss()` for the unified
 * Scout View MCP App (`ui://scout/view.html`).
 *
 * Uses Scout's real `card-css.ts` tokens (`--c-warn`, `--c-muted`, `--c-line`,
 * `--c-line2`, `--c-bad`, `--c-ok`) and `ledger-css.ts` (`l-*`) 30px rows.
 */
export function viewCss(): string {
  return `
.ledger :where(button.l-row,button.l-link){margin:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.ledger button.l-row{padding:0 var(--l-pad);width:100%}
.v-group{--rail:80px;position:relative;display:grid;grid-template-columns:var(--rail) minmax(0,1fr);padding:3px 0}
.v-group:first-child{padding-top:0}
.v-group+.v-group::before{content:"";position:absolute;top:0;left:calc(var(--rail) + var(--l-pad));right:var(--l-pad);height:1px;background:var(--c-line)}
.v-group .l-item+.l-item::before{display:none}
.v-rail{display:flex;align-items:center;gap:5px;box-sizing:border-box;height:30px;padding:1px 6px 0 var(--l-pad);color:var(--c-muted);font-size:11px;font-weight:500}
.v-rail>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.v-rail>b{color:var(--c-muted);opacity:.65;font-weight:400}
.v-none{box-sizing:border-box;width:16px;height:16px;border:1px dashed var(--c-line2);border-radius:30%}
.v-call{border-radius:8px;background:color-mix(in srgb,var(--c-warn) 7%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--c-warn) 24%,var(--c-line));transition:background .18s,box-shadow .18s}
.v-call.m-done{background:none;box-shadow:inset 0 0 0 1px transparent}
.v-call>.l-row{height:auto;min-height:30px;padding-block:5px;align-items:start}
.v-call .l-coin{margin-top:2px}
.v-call .l-t>span{font-weight:600;white-space:normal}
.v-call .l-detail{gap:6px;padding:0 var(--l-pad) 9px 32px}
.v-call .l-detail>p{color:var(--c-muted)}
.v-opts{display:flex;flex-wrap:wrap;gap:6px}
.v-btn{min-height:24px;padding:0 10px;border:1px solid var(--c-line2);border-radius:6px;background:color-mix(in srgb,var(--c-ink) 3%,transparent);color:var(--c-ink);font:500 12px/1 var(--sans);cursor:pointer;transition:background .12s}
.v-btn:hover{background:var(--c-hover)}
.v-btn[data-main]{border-color:transparent;background:var(--c-ink);color:var(--c-bg)}
.v-strip{display:flex;flex-wrap:wrap;gap:12px;align-items:center;min-height:30px;padding:0 var(--l-pad);color:var(--c-muted);font-size:12px}
.v-strip b{color:var(--c-ink);font-weight:500}
.v-empty{display:flex;align-items:center;min-height:30px;padding:0 var(--l-pad);color:var(--c-muted);font-size:12px}
.v-cap{position:relative;margin-top:3px}
.v-cap::before{content:"";position:absolute;top:0;left:var(--l-pad);right:var(--l-pad);height:1px;background:var(--c-line)}
.v-cap>div{display:flex;align-items:center;gap:8px;height:30px;padding:0 var(--l-pad)}
.v-cap .scout-mark{flex:none;width:14px;height:14px;opacity:.9}
.v-cap-right{margin-left:auto;display:inline-flex;gap:12px;align-items:center}
.v-tabs{display:inline-flex;flex-wrap:wrap;gap:10px}
.v-fold{display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:0fr;opacity:0;transition:grid-template-rows .16s ease,opacity .12s}
.v-fold[data-open]{grid-template-rows:1fr;opacity:1}
.v-fold>div{min-height:0;overflow:hidden}
@container ledger (max-width:480px){
  .v-group{--rail:0px;grid-template-columns:minmax(0,1fr);padding:5px 0}
  .v-rail{height:20px}
  .l-row{grid-template-columns:16px minmax(0,1fr) minmax(30px,auto) 12px;height:auto;min-height:38px;padding-block:3px}
  .l-row>:is(.l-coin,.v-none,time,.l-chev){grid-row:1/span 2}
  .l-row>:is(.l-coin,.v-none){grid-column:1}
  .l-row>.l-t{grid-column:2;grid-row:1}
  .l-row>.l-now{grid-column:2;grid-row:2;justify-content:flex-start;line-height:16px;text-align:left}
  .l-row:not(:has(>.l-now)){min-height:30px}
}
@media (prefers-reduced-motion:reduce){.ledger,.ledger *,.ledger *::before,.ledger *::after{animation:none!important;transition:none!important}}
`.trim();
}
