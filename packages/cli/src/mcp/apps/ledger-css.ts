/**
 * The Work card's own rules (ledger-view.ts), after the shared card stylesheet.
 *
 * Rows stop at 760px, so a wide chat never pulls a title away from its state. The mark in the header is as wide as the
 * rows' coin column, with the same gap after it.
 */
export function ledgerCss(): string {
  return `
@property --sweep{syntax:"<angle>";inherits:false;initial-value:0deg}
.card{padding-bottom:4px}
.card:empty{display:none}
.ledger{--l-pad:6px;container:ledger / inline-size;max-width:760px;margin:0 -4px;line-height:20px;font-variant-numeric:tabular-nums}
.ledger :is(ul,p,h4){margin:0;padding:0;list-style:none;font:inherit}
.ledger [data-key]{cursor:pointer}
.ledger [data-key]:focus-visible{outline:2px solid var(--c-muted);outline-offset:-1px;border-radius:6px}
.l-sum,.l-t>span,.l-quiet,.l-part>span,.l-pill>span,.l-lists li>:first-child,.l-who{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.l-sum,.l-link,.l-t small,.l-quiet,.l-row time,.l-dim,.l-more,.l-note{font-size:12px;color:var(--c-muted)}
.l-hd{display:flex;align-items:center;height:26px;padding:0 var(--l-pad);border-bottom:1px solid var(--c-line)}
.l-hd .scout-mark{width:16px;height:16px;margin-right:10px}
.l-hd b{font-weight:500}
.l-sum{flex:1;margin:0 12px 0 10px;padding-left:10px;line-height:12px;border-left:1px solid var(--c-line2)}
.l-link{flex:none;white-space:nowrap}
.l-link:hover{color:var(--c-ink)}
.l-main{color:var(--c-ink);font-weight:500}
.l-main:hover{text-decoration:underline;text-underline-offset:3px}
.l-go{width:7px;height:7px;margin-left:1px;fill:none;stroke:currentColor;stroke-width:1.2}
.l-hd+.l-rows{padding-top:3px}
.l-item{position:relative}
.l-row{display:grid;grid-template-columns:16px minmax(0,1.3fr) minmax(0,1fr) 48px;align-items:center;column-gap:10px;height:28px;padding:0 var(--l-pad);border-radius:6px;transition:background-color 120ms linear}
.l-row:hover,.l-open>.l-row{background:var(--c-hover)}
.l-t{display:flex;gap:8px;min-width:0}
.l-t small{flex:none;display:none}
:is(.m-done,.m-cancelled) .l-t{color:var(--c-muted)}
.l-now{display:flex;min-width:0;font-size:12px}
.m-failed .l-quiet{color:var(--c-bad)}
.l-part,.l-pill{display:inline-flex;align-items:center;gap:6px;min-width:0}
.l-pill{height:18px;padding:0 8px 0 7px;border-radius:9px;background:color-mix(in srgb,var(--c-warn) 18%,transparent);font-weight:500}
.l-wait{flex:none;width:6px;height:6px;border-radius:50%;background:var(--c-warn)}
.l-row time{text-align:right;white-space:nowrap}
.l-jump{position:absolute;top:0;right:0;display:grid;place-items:center end;width:28px;height:28px;padding-right:var(--l-pad);opacity:0}
.l-jump .l-go{width:8px;height:8px}
.l-row:hover+.l-jump,.l-jump:hover,.l-jump:focus-visible{opacity:1}
.l-item:has(.l-row:hover,.l-jump:hover,.l-jump:focus-visible)>.l-row:has(+.l-jump) time{opacity:0}
.l-coin{position:relative;display:block;width:16px;height:16px;color:var(--tint,var(--c-ink))}
.l-coin>span{display:grid;place-items:center;height:100%;border-radius:30%;background:linear-gradient(180deg,color-mix(in srgb,var(--c-ink) 10%,var(--c-bg)),color-mix(in srgb,var(--c-ink) 3%,var(--c-bg)));box-shadow:0 0 0 1px var(--c-line2)}
.l-coin>span svg{display:block;width:9px;height:9px;fill:currentColor}
.l-coin b{font:600 9px/1 var(--mono)}
.l-coin::before,.l-coin::after{content:"";position:absolute;inset:-2.5px;border:1px solid transparent;border-radius:7px;pointer-events:none}
:is(.m-working,.m-part) .l-coin::before{border-color:color-mix(in srgb,currentColor 40%,transparent)}
:is(.m-working,.m-part) .l-coin::after{inset:-3px;border:0;padding:1.5px;border-radius:7.5px;background:conic-gradient(from var(--sweep),transparent 0deg 240deg,currentColor 345deg,transparent 360deg);mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0);animation:l-orbit 2400ms linear var(--l-phase,0ms) infinite}
.m-waiting .l-coin::before{border:1.5px solid var(--c-warn)}
.m-failed .l-coin::before{border:1.5px solid var(--c-bad)}
:is(.m-starting,.m-cancelled) .l-coin>span{opacity:.5}
.l-notch,.l-tick{position:absolute;right:-4px;bottom:-4px;border:1.5px solid var(--c-bg);border-radius:50%}
.l-notch{width:9px;height:9px;background:var(--c-warn)}
.l-tick{width:11px;height:11px;background:var(--c-ok);fill:none;stroke:var(--c-bg);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
@keyframes l-orbit{to{--sweep:360deg}}
.l-detail{display:grid;gap:10px;padding:6px var(--l-pad) 12px 32px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
.l-q{font-size:13px;max-width:68ch}
.l-said{max-width:68ch;white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:6;-webkit-box-orient:vertical;overflow:hidden}
.l-lists{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:10px 28px}
.l-lists h4{font-size:11px;color:var(--c-muted)}
.l-lists li{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:20px}
.l-lists li>:last-child{flex:none;color:var(--c-muted)}
.l-lists li>b{display:inline-flex;align-items:center;gap:6px;max-width:60%;color:var(--c-ink);font-weight:500}
.l-detail footer{display:flex;align-items:center;gap:14px;color:var(--c-muted)}
.l-who{flex:1}
.l-more{padding:2px var(--l-pad) 0 32px}
.l-note{display:flex;gap:10px;margin:0;line-height:16px}
@container ledger (min-width:640px){.l-t small{display:block}.l-name{display:none}}
@container ledger (max-width:480px){
.l-row{grid-template-columns:16px minmax(0,1fr) 48px}
:is(.m-waiting,.m-part,.m-failed)>.l-row{grid-template-columns:16px minmax(0,1fr) fit-content(46%) 48px}
:is(.m-working,.m-starting,.m-done,.m-cancelled) .l-now,.l-lead{display:none}
}
@media (hover:none){.l-jump{display:none}.l-row{height:40px}}
@media (prefers-reduced-motion:reduce){.l-item .l-coin::after{animation:none}.l-row{transition:none}}
`;
}
