/** The Handoff card, layered after the shared card and coin stylesheets. */
export function handoffCss(): string {
  return `
.h-body{display:grid;gap:12px;padding:10px 2px 0;container:handoff/inline-size}
.h-body :is(ul,p,h3,h4){margin:0;padding:0;list-style:none}
.h-lead h3{font-size:19px;font-weight:600;line-height:26px;letter-spacing:-.01em;overflow-wrap:anywhere}
.h-lead p{color:var(--c-muted);overflow-wrap:anywhere}
.h-lead p.h-bad{color:var(--c-bad)}
.h-say{padding:7px 10px;border-radius:var(--br);background:var(--c-inset);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.h-who{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;margin:0;padding:0;border:0;min-width:0}
.h-who.h-two{grid-template-columns:repeat(2,minmax(0,1fr))}
.h-hide{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.h-agent{position:relative;z-index:0;display:grid;grid-template-columns:minmax(0,1fr);justify-items:center;align-content:start;gap:1px;padding:13px 6px 10px;border-radius:10px;text-align:center}
.h-agent b,.h-agent>span:not(.l-coin){max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.h-agent>b{margin-top:7px;font-weight:600}
.h-agent>span:not(.l-coin){color:var(--c-muted);font-size:12px;line-height:17px}
.h-agent .l-coin{width:26px;height:26px}
.h-agent .l-coin>span svg{width:15px;height:15px}
.h-agent .l-coin b{font-size:13px}
.h-has::before{content:"";position:absolute;z-index:-1;inset:0;border-radius:10px;background:color-mix(in srgb,var(--c-ink) 8%,transparent)}
.h-took::before{animation:h-pass .6s cubic-bezier(.3,.9,.3,1)}
@keyframes h-pass{from{transform:translateX(calc(-100% - 4px))}}
label.h-agent{cursor:pointer}
label.h-agent:hover{background:var(--c-hover)}
.h-agent.h-on{box-shadow:inset 0 0 0 1.5px var(--c-ink)}
.h-agent input{position:absolute;opacity:0;pointer-events:none}
.h-agent:has(input:focus-visible){outline:2px solid var(--c-muted);outline-offset:2px}
.h-find{display:flex;gap:8px}
.h-body h4{margin-bottom:-8px;color:var(--c-muted);font-size:12px;font-weight:500}
.h-items li>:is(label,div){display:grid;grid-template-columns:16px minmax(0,1fr);align-items:center;gap:11px;min-height:34px;padding:4px 0}
.h-items li+li{border-top:1px solid var(--c-line)}
.h-checks{margin:0 0 8px 27px;min-width:0}
.h-checks>.c-btn{font-size:12px}
.h-checks p{color:var(--c-muted);font-size:12px;overflow-wrap:anywhere}
.h-items label{cursor:pointer}
.h-items input{appearance:none;display:grid;place-items:center;width:16px;height:16px;margin:0;border:1px solid var(--c-line2);border-radius:4px;cursor:inherit}
.h-items input:checked{border-color:transparent;background:var(--c-ink)}
.h-items input:checked::before{content:"";width:8px;height:4px;margin-top:-2px;border:solid var(--c-bg);border-width:0 0 1.6px 1.6px;rotate:-45deg}
.h-items li>*>span{display:flex;flex-wrap:wrap;align-items:baseline;gap:0 9px;min-width:0}
.h-items b{font-weight:500}
.h-items small{min-width:0;color:var(--c-muted);font-size:12px;overflow-wrap:anywhere}
.h-items .h-old small{color:var(--c-warn)}
.h-items .h-off b{color:var(--c-muted);font-weight:400}
.h-tick{width:12px;height:12px;margin:2px;fill:none;stroke:var(--c-muted);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.h-dash{width:8px;height:1px;margin:0 4px;background:var(--c-line2)}
.h-note{display:block;width:100%;min-height:52px;padding:7px 10px;border:1px solid var(--c-line2);border-radius:var(--br);background:transparent;color:var(--c-ink);font:inherit;font-size:12px;line-height:18px;resize:vertical}
.h-note::placeholder{color:var(--c-faint)}
.c-acts{min-width:0}
.c-acts .c-btn{overflow:hidden;text-overflow:ellipsis}
.h-body :is(input,textarea):focus-visible{outline:2px solid var(--c-muted);outline-offset:1px}
@container handoff (max-width:350px){.h-who{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (prefers-reduced-motion:reduce){.h-took::before{animation:none}}
@media (pointer:coarse){.h-items li>:is(label,div){min-height:44px}}
`;
}
