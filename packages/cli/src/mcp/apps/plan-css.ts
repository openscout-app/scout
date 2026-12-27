/** The plan table's own rules (plan-view.ts), after the Work card's: the coin, links and chevron are the same ones. */
export function planCss(): string {
  return `
.plan{--p-pad:6px;--p-rh:30px;--p-mid:15px;--p-wire:color-mix(in srgb,var(--c-ink) 26%,var(--c-bg));--p-lit:color-mix(in srgb,var(--c-ink) 72%,var(--c-bg));container:plan/inline-size;max-width:960px;margin:0 -4px;line-height:20px;font-variant-numeric:tabular-nums}
.plan :is(ul,li,p){margin:0;padding:0;list-style:none;font:inherit}
.plan b{font-weight:500}
.plan code{font:11.5px var(--mono);overflow-wrap:anywhere}
.plan [data-key]{cursor:pointer}
.plan :is(.l-link,.l-more,.c-btn):focus-visible{outline:2px solid var(--c-muted);outline-offset:1px;border-radius:6px}
.p-head,.p-foot{display:flex;align-items:center;margin:0 var(--p-pad)}
.p-head{gap:8px;height:30px;border-bottom:1px solid var(--c-line)}
.p-head .scout-mark{width:16px;height:16px;opacity:.9}
.p-head>b{flex:none}
.p-head>span{flex:1;min-width:0;overflow:hidden;color:var(--c-muted);text-overflow:ellipsis;white-space:nowrap}
.p-foot{gap:12px;min-height:38px;border-top:1px solid var(--c-line)}
.p-foot>span{flex:1;min-width:0;color:var(--c-muted);font-size:12px;line-height:16px}
.p-foot .c-btn{--bh:24px;display:inline-flex;flex:none;align-items:center;font-size:12px}
.plan .p-more{display:flex;width:max-content;margin:2px 0 6px 24px}
.plan .p-rows{--p-lead:8px;display:grid;grid-template-columns:var(--p-lead) fit-content(38%) fit-content(26%) fit-content(20%) minmax(0,1fr) auto 12px;column-gap:16px;padding:0 var(--p-pad)}
.plan .p-rows[data-rail]{--p-lead:34px}
.p-item,.p-labels,.p-row{position:relative;display:grid;grid-column:1/-1;grid-template-columns:subgrid;align-items:center}
.p-rows .p-labels{height:24px;color:var(--c-muted);font-size:11px;white-space:nowrap}
.p-lined::before,.p-lined[data-merged]::after{content:"";position:absolute;grid-area:1/1/2/-1;inset:0 0 auto;height:1px;background:var(--c-line)}
.p-lined[data-merged]::before{grid-column:1/5}
.p-lined[data-merged]::after{grid-column:6/-1}
.p-row{height:var(--p-rh)}
.p-row>*{min-width:0;white-space:nowrap}
.p-row::before{content:"";position:absolute;inset:0 calc(-1*var(--p-pad));border-radius:6px;transition:background-color .12s}
.p-row:hover::before,.p-item[data-open]>.p-row::before{background:var(--c-hover)}
.p-row:has(.p-hit:focus-visible)::before{outline:2px solid var(--c-muted);outline-offset:-2px}
.p-hit::after{content:"";position:absolute;inset:0 calc(-1*var(--p-pad))}
.p-hit:focus-visible{outline:none}
.p-hit,.p-target>span:last-child,.p-host,.p-owns{overflow:hidden;text-overflow:ellipsis}
.p-row :is(.p-n,.p-host,.p-owns,.p-state,.p-back){font-size:12px;color:var(--c-muted)}
.p-name,.p-target{display:flex;align-items:center;gap:8px;min-width:0}
.p-row .p-name{font-weight:500}
.p-hit{min-width:0}
.p-target .l-coin{flex:none}
.p-row .l-chev{justify-self:center}
.p-row:hover .l-chev{opacity:.95}
.p-item[data-open]>.p-row .l-chev{rotate:225deg;margin-bottom:-2px;opacity:.95}
.p-item .l-coin>span{opacity:1}
.p-item[data-phase="review"] .l-coin::before{border-color:color-mix(in srgb,currentColor 40%,transparent)}
.p-back{display:inline-flex;flex:none;align-items:center;gap:4px;font-weight:400}
.p-return{width:10px;height:10px;fill:none;stroke:currentColor;stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round}
.p-row .p-host[data-away]{color:var(--c-ink);font-weight:500}
.p-state{min-width:52px}
.p-item:is([data-phase="working"],[data-phase="review"]) .p-state{color:var(--c-ink);font-weight:500}
.p-item[data-phase="failed"] .p-state{color:var(--c-bad);font-weight:500}
.p-back[data-on]{color:var(--c-ink)}
.plan[data-standing="working"] .p-item[data-phase="planned"] :is(.p-name,.p-target,.p-host){color:var(--c-muted)}
.p-rows .p-brief{z-index:1;grid-column:5;align-self:center;min-width:0;margin-left:-8px;padding-left:7px;border-left:1px solid var(--c-line2);color:var(--c-muted);font-size:12px;line-height:18px;pointer-events:none}
.p-brief>span{display:-webkit-box;overflow:hidden;-webkit-box-orient:vertical;-webkit-line-clamp:calc(var(--span) + 1)}
.p-brief b{color:var(--c-ink);font-weight:400}
.p-quiet :is(.p-owns,.p-brief){grid-column:5/span 2}
.p-quiet .p-state{display:none}
.p-brief[data-off]{opacity:0}
.p-node{display:grid;justify-self:end}
.p-rail{position:absolute;z-index:1;top:0;left:0;width:34px;height:100%;pointer-events:none}
.p-rail>i{position:absolute;background:var(--p-wire)}
.p-rail>i[data-on]{background:var(--p-lit)}
.p-into,.p-out{left:25px;width:2px}
.p-into{top:0;height:calc(var(--p-mid) - 11px)}
.p-out{top:calc(var(--p-mid) + 11px);bottom:0}
.p-up,.p-down{left:4px;width:1.5px}
.p-up{top:0;height:var(--p-mid)}
.p-down{top:var(--p-mid);bottom:0}
.p-tap{top:calc(var(--p-mid) - .75px);left:4px;width:10px;height:1.5px}
.p-rail>i[data-kind="loop"]:is(.p-up,.p-down):not([data-on]){background:repeating-linear-gradient(var(--p-wire) 0 3px,transparent 3px 5px)}
.p-tip{position:absolute;top:calc(var(--p-mid) - 4px);left:9px;width:6px;height:8px;fill:var(--p-wire)}
.p-tip[data-on]{fill:var(--p-lit)}
.p-detail{display:grid;grid-column:1/-1;gap:6px;min-width:0;padding:8px 0 12px 24px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
.p-rows[data-rail] .p-detail{padding-left:50px}
.p-detail>p{max-width:82ch}
.p-scope{white-space:pre-wrap}
.p-dim,.p-detail footer{color:var(--c-muted)}
.plan .p-said{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.p-detail footer{display:flex;align-items:baseline;gap:14px}
.p-detail footer>span{flex:1;min-width:0}
@container plan (max-width:560px){
.plan .p-rows{grid-template-columns:var(--p-lead) fit-content(60%) minmax(0,1fr) auto 12px;column-gap:10px}
.p-labels,.p-row .p-owns,.p-labels+.p-item::before{display:none!important}
.p-row{grid-template-rows:20px 18px;align-content:center;height:48px}
.p-n,.p-node{grid-area:1/1}
.p-name{grid-area:1/2/auto/4}
.p-target{grid-area:2/2;color:var(--c-muted);font-size:12px}
.p-host{grid-area:2/3}
.p-state{grid-area:1/4;min-width:0}
.p-row .l-chev{grid-area:1/5}
.plan .p-rows .p-brief{grid-column:1/-1;grid-row:1!important;margin:8px 0;padding-left:0;border:0;opacity:1}
.p-brief>span{-webkit-line-clamp:3}
.p-lined[data-merged]::before{grid-column:1/-1}
.p-lined[data-merged]::after{display:none}
.p-detail{padding-left:18px}
.p-rows[data-rail] .p-detail{padding-left:44px}
.p-detail footer{flex-wrap:wrap}
}
@media (hover:none){.plan{--p-rh:40px;--p-mid:20px}}
@media (prefers-reduced-motion:reduce){.p-item .l-coin::after{animation:none}.p-row::before,.p-row .l-chev{transition:none}}
`;
}
