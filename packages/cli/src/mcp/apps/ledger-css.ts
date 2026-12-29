/** Shared 16px harness coin rules used by Work, Radar, Swarm Plan, and Control Plane. */
export function coinCss(): string {
  return `
@property --sweep{syntax:"<angle>";inherits:false;initial-value:0deg}
.l-coin{position:relative;display:block;width:16px;height:16px;color:var(--tint,var(--c-ink))}
.l-coin>span{display:grid;place-items:center;height:100%;border-radius:30%;background:color-mix(in srgb,var(--c-ink) 6%,var(--c-bg));box-shadow:0 0 0 1px var(--c-line2)}
.l-coin>span svg{display:block;width:9px;height:9px}
.l-coin>span svg:not(.scout-mark){fill:currentColor}
.l-coin b{font:600 9px/1 var(--mono)}
.l-coin::before,.l-coin::after{content:"";position:absolute;inset:-2.5px;border:1px solid transparent;border-radius:7px;pointer-events:none}
:is(.m-working,.m-part) .l-coin::before{border-color:color-mix(in srgb,currentColor 40%,transparent)}
:is(.m-working,.m-part) .l-coin::after{inset:-3px;border:0;padding:1.5px;border-radius:7.5px;background:conic-gradient(from var(--sweep),transparent 0 240deg,currentColor 345deg,transparent);mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0);animation:l-orbit 2.4s linear var(--l-phase,0ms) infinite}
.m-waiting .l-coin::before{border:1.5px solid var(--c-warn)}
.m-failed .l-coin::before{border:1.5px solid var(--c-bad)}
.m-cancelled .l-coin>span{opacity:.5}
.l-notch,.l-stop,.l-tick,.l-block{position:absolute;right:-4px;bottom:-4px;border:1.5px solid var(--c-bg);border-radius:50%}
.l-notch,.l-stop{width:9px;height:9px;background:var(--c-muted)}
.l-notch{background:var(--c-warn)}
.l-tick,.l-block{width:11px;height:11px;fill:none;stroke:var(--c-bg);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;background:var(--c-ok)}
.l-block{background:linear-gradient(transparent 3px,var(--c-bg) 0 5px,transparent 0) center/5px 8px no-repeat,var(--c-bad)}
@keyframes l-orbit{to{--sweep:360deg}}
@media (prefers-reduced-motion:reduce){.l-coin::after{animation:none}}
`;
}

/** The Work and Radar ledger stylesheet, layered after the shared card stylesheet. */
export function ledgerCss(): string {
  return `${coinCss()}
.card{padding-bottom:4px}
.card:empty{display:none}
.ledger{--l-pad:6px;container:ledger/inline-size;max-width:960px;margin:0 -4px;line-height:20px;font-variant-numeric:tabular-nums}
.ledger :is(ul,p,h4){margin:0;padding:0;list-style:none;font:inherit}
.ledger [data-key]{cursor:pointer}
.ledger [data-key]:focus-visible{outline:2px solid var(--c-muted);outline-offset:-1px;border-radius:6px}
.l-sum,.l-t>span,.l-t small,.l-quiet,.l-part>span,.l-pill>span,.l-lists li>:first-child,.l-who{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.l-link,.l-t small,.l-quiet,.l-row time,.l-dim,.l-more,.l-note{font-size:12px;color:var(--c-muted)}
.l-hd,.l-lists li,.l-detail footer{display:flex;align-items:center}
.l-hd{height:30px;padding:0 var(--l-pad);border-bottom:1px solid var(--c-line)}
.l-hd .scout-mark{width:16px;height:16px;margin-right:10px;opacity:.9}
.l-sum{flex:1;margin-right:12px;font-size:13px;font-weight:500}
.l-link{flex:none;white-space:nowrap}
.l-link:hover,.l-jump:hover,.l-more:hover{color:var(--c-ink)}
.l-main{color:var(--c-ink);font-weight:500}
.l-main:hover{text-decoration:underline;text-underline-offset:3px}
.l-go{width:7px;height:7px;margin-left:2px;fill:none;stroke:currentColor;stroke-width:1.2}
.l-chev{width:5px;height:5px;margin:0 2px 2px;border-right:1.4px solid;border-bottom:1.4px solid;rotate:45deg;opacity:.45;transition:rotate .14s,opacity .12s}
:is(.l-row:hover,.l-open>.l-row,.l-more:hover) .l-chev{opacity:.95}
.l-open>.l-row .l-chev,.l-less .l-chev{rotate:225deg;margin-bottom:-2px}
.l-item{position:relative}
.l-item+.l-item::before{content:"";position:absolute;top:0;left:var(--l-pad);right:var(--l-pad);height:1px;background:var(--c-line);pointer-events:none}
:is(.l-item:hover,.l-open)::before,:is(.l-item:hover,.l-open)+.l-item::before{opacity:0}
.l-row{display:grid;grid-template-columns:16px minmax(110px,1.15fr) minmax(0,1fr) minmax(30px,auto) 12px;align-items:center;gap:10px;height:30px;padding:0 var(--l-pad);border-radius:6px;transition:background .12s}
.l-row:hover,.l-open>.l-row,div.l-more:hover{background:var(--c-hover)}
.l-open>.l-row .l-t>span{font-weight:500}
.l-t,.l-now{display:flex;align-items:baseline;min-width:0}
.l-t{gap:8px}
.l-t small{flex:none;max-width:120px;display:none}
.m-cancelled .l-t{color:var(--c-muted)}
.l-now{justify-content:flex-end;text-align:right;font-size:12px}
:is(.m-failed,.m-blocked) .l-quiet{color:var(--c-bad)}
.l-part,.l-pill,.l-lists li>b,.l-more{display:inline-flex;align-items:center;gap:6px}
.l-part,.l-pill{min-width:0}
.l-pill{height:18px;padding:0 8px 0 7px;border-radius:9px;background:color-mix(in srgb,var(--c-warn) 18%,transparent);font-weight:500}
.l-wait{flex:none;width:6px;height:6px;border-radius:50%;background:var(--c-warn)}
.l-row time{text-align:right;white-space:nowrap}
:is(.m-working,.m-part,.m-waiting) .l-row time{color:var(--c-ink)}
.l-jump{position:absolute;top:0;right:22px;display:grid;place-items:center end;width:28px;height:30px;padding-right:4px;opacity:0;color:var(--c-muted)}
.l-jump .l-go{width:8px;height:8px}
.l-row:hover+.l-jump,.l-jump:is(:hover,:focus-visible){opacity:1}
.l-item:has(.l-row:hover,.l-jump:is(:hover,:focus-visible))>.l-row:has(+.l-jump) time{opacity:0}
.l-detail{display:grid;gap:8px;padding:6px var(--l-pad) 12px 32px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
.l-q{font-size:13px;max-width:68ch}
.l-said{max-width:68ch;white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}
.l-lists{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:10px 28px}
.l-lists h4{font-size:11px;color:var(--c-muted)}
.l-lists li,.l-detail footer{gap:12px}
.l-lists li{justify-content:space-between;min-height:20px}
.l-lists li>:last-child,.l-detail footer{color:var(--c-muted)}
.l-lists li>:last-child{flex:none}
.l-lists li>b{max-width:60%;color:var(--c-ink);font-weight:500}
.l-who{flex:1}
.l-more{height:26px;margin:2px 0 0 24px;padding:0 8px;border-radius:6px}
.l-note{display:flex;align-items:center;gap:10px;margin:0;padding:0 var(--l-pad);line-height:18px}
@container ledger (min-width:420px){.l-t small{display:block}.l-name{display:none}}
@container ledger (max-width:480px){.l-row{grid-template-columns:16px minmax(0,1fr) minmax(30px,auto) 12px}:is(.m-waiting,.m-part,.m-failed,.m-blocked)>.l-row{grid-template-columns:16px minmax(0,1fr) fit-content(46%) minmax(30px,auto) 12px}:is(.m-working,.m-starting,.m-done,.m-cancelled) .l-now,.l-lead{display:none}}
.r-frame{--l-pad:10px;margin:2px 0;padding:0 0 4px;max-width:920px;border:1px solid var(--c-line2);border-radius:10px;background:color-mix(in srgb,var(--c-ink) 2%,var(--c-bg));box-shadow:inset 0 1px 0 color-mix(in srgb,#fff 5%,transparent)}
.r-frame .l-hd{height:38px;gap:8px;padding:0 10px}
.r-frame .l-hd .scout-mark{margin-right:2px}
.r-frame .l-sum{margin-right:auto}
.r-ctrl{display:flex;align-items:center;gap:6px;flex:none}
.r-seg{display:inline-flex;align-items:center;gap:1px;padding:2px;border-radius:6px;background:var(--c-inset);box-shadow:inset 0 0 0 1px var(--c-line)}
.r-seg-b{display:inline-flex;align-items:center;height:21px;padding:0 8px;border-radius:4.5px;font-size:11.5px;color:var(--c-muted);white-space:nowrap;user-select:none}
.r-seg-b:hover{color:var(--c-ink)}
.r-seg-b[aria-pressed="true"]{background:var(--c-bg);color:var(--c-ink);font-weight:500;box-shadow:0 0 0 1px var(--c-line2)}
.r-icon{display:grid;place-items:center;width:24px;height:24px;border-radius:5px;color:var(--c-muted)}
.r-icon:hover{background:var(--c-hover);color:var(--c-ink)}
.r-icon svg{width:13px;height:13px}
.r-sec{display:flex;align-items:baseline;gap:6px;padding:8px 12px 3px;font-size:11px;font-weight:500;color:var(--c-muted)}
.r-sec b{font-weight:400;color:var(--c-faint)}
.r-sec+.l-rows>.l-item:first-child::before{display:none}
.r-frame .l-rows{padding:2px 4px 0}
.r-frame .l-item+.l-item::before{left:36px;right:8px}
.r-frame .l-row{grid-template-columns:16px minmax(0,1fr) fit-content(46%) minmax(30px,auto) 12px;height:auto;min-height:38px;padding:5px 8px}
.r-frame .l-row:has(.l-now:empty){grid-template-columns:16px minmax(0,1fr) minmax(30px,auto) 12px}
.r-frame .l-now:empty{display:none}
.r-main{display:flex;flex-direction:column;gap:1px;min-width:0}
.r-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:18px;font-weight:500}
.m-idle .r-title{font-weight:400;color:color-mix(in srgb,var(--c-ink) 88%,var(--c-muted))}
.r-sub{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;line-height:15px;color:var(--c-muted)}
.r-sub code{font:11px/15px var(--mono)}
.r-frame .l-jump{top:50%;right:26px;translate:0 -50%;height:28px}
.r-well{grid-template-columns:minmax(0,1fr);margin:2px 8px 8px 34px;padding:10px 12px;border:1px solid var(--c-line);border-radius:7px;background:var(--c-inset)}
.r-well .l-lists>section{min-width:0}
.r-well .l-lists li{align-items:baseline}
.r-well .l-lists li>:first-child{white-space:normal;overflow-wrap:anywhere;overflow:visible;text-overflow:clip}
.r-frame .l-more{margin:4px 4px 2px 32px}
.r-frame .c-empty{padding:14px 12px 10px}
.r-note{padding:6px 12px 4px;margin:0;border-top:1px solid var(--c-line);font-size:11.5px;color:var(--c-muted)}
@container ledger (max-width:520px){.r-frame .l-hd{flex-wrap:wrap;height:auto;min-height:36px;padding-block:6px}}
@media (prefers-reduced-motion:no-preference){.r-icon[aria-busy="true"] svg{animation:r-spin .85s linear infinite}@keyframes r-spin{to{transform:rotate(1turn)}}}
@media (hover:none){.l-jump{display:none}.l-row{min-height:42px}}
@media (prefers-reduced-motion:reduce){.l-row,.l-chev{transition:none}}
`;
}
