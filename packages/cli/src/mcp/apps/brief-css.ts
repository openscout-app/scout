/**
 * The session brief: the Session Peek card and the detail under an open Radar
 * row. One surface and one text column. The current work is the largest text;
 * facts and steps share a label column; the harness coin hangs in the gutter.
 */
export function briefCss(): string {
  return `
.ledger :where(h3,dl,dd,ol){margin:0;padding:0;list-style:none;font:inherit}
.r-frame .l-open{border-radius:8px;background:var(--c-hover)}
.r-frame .l-open>.l-row,.r-frame .l-open>.l-row:hover{background:none}
.sb-peek{padding:12px 6px 6px}
.sb-hd{display:grid;grid-template-columns:16px minmax(0,1fr) fit-content(46%);column-gap:10px;padding:0 8px}
.sb-hd .l-coin{margin-top:2px}
.sb-hd .sb-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:19px;font-weight:600;overflow-wrap:anywhere}
.sb-hd .r-sub{display:block;white-space:normal;overflow-wrap:anywhere;line-height:17px}
.sb-state{display:flex;flex-direction:column;align-items:flex-end;min-width:0;font-size:12px;line-height:19px;font-weight:500}
.sb-state>span{max-width:100%}
.sb-state time{font-size:11.5px;line-height:17px;font-weight:400;color:var(--c-muted);white-space:nowrap}
.m-working .sb-state .l-quiet{color:var(--c-ink)}
.sb-body{padding:4px 8px 6px 34px;overflow-wrap:anywhere}
.sb-peek .sb-body{padding-top:12px}
.sb-body .sb-now{margin-top:8px;max-width:62ch;font-size:14px;line-height:21px;text-wrap:pretty}
.sb-peek .sb-now{font-size:15px;line-height:23px}
.sb-body .sb-rest{margin-top:4px;max-width:72ch;font-size:13px;line-height:20px;color:var(--c-muted);text-wrap:pretty}
.sb-body .sb-dim{margin-top:6px;font-size:12px;line-height:18px;color:var(--c-muted)}
.sb-body :is(.sb-now,.sb-rest,.sb-ask) code{padding:1px 4px;border-radius:4px;background:color-mix(in srgb,var(--c-ink) 7%,transparent);font:.9em/1.4 var(--mono)}
.sb-ask{--tone:var(--c-warn);margin:0 -10px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--tone) 11%,transparent)}
.sb-bad{--tone:var(--c-bad)}
.sb-ask b{display:block;font-size:12px;line-height:18px;font-weight:600;color:var(--tone)}
.sb-ask p{font-size:14px;line-height:21px;max-width:68ch}
.sb-exact{white-space:pre-wrap}
.sb-bad p{font-size:13px;line-height:19px}
.sb-ask+.sb-rest{margin-top:8px}
.sb-facts{display:grid;gap:4px;margin-top:12px;font-size:12.5px;line-height:19px}
.sb-facts>:is(div,li){display:grid;grid-template-columns:64px minmax(0,1fr) auto;column-gap:10px}
.sb-facts :is(dt,.sb-verb,.sb-when){font-size:12px;color:var(--c-muted)}
.sb-facts dd{max-width:72ch;color:color-mix(in srgb,var(--c-ink) 88%,var(--c-muted))}
.sb-facts code{font:11.5px/19px var(--mono)}
.sb-facts .sb-prose{grid-column:span 2}
.sb-facts .sb-prose+.sb-when{grid-column:3}
.sb-quiet{color:var(--c-muted)}
.sb-when{white-space:nowrap}
.sb-when b{font-weight:500;color:var(--c-bad)}
.sb-body>:first-child{margin-top:0}
.sb-body .sb-clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.sb-ft{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;margin-top:8px;font-size:12px;color:var(--c-muted)}
.sb-toggle,.sb-act{display:inline-flex;align-items:center;gap:6px;height:var(--bh);padding:0 8px;border-radius:6px;white-space:nowrap;user-select:none}
.sb-toggle{min-width:0;max-width:calc(100% + 8px);margin-left:-8px}
.sb-toggle>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.sb-toggle[aria-expanded="true"] .l-chev{rotate:225deg;margin-bottom:-2px}
:is(.sb-toggle,.sb-act):hover{background:var(--c-hover);color:var(--c-ink)}
.sb-toggle:hover .l-chev{opacity:.95}
.sb-acts{display:flex;align-items:center;gap:2px;margin:0 -8px 0 auto}
.sb-acts .r-icon{width:var(--bh);height:var(--bh)}
.sb-go{color:var(--c-ink);font-weight:500}
.sb-more{margin-top:6px;padding:8px 0 4px;border-top:1px solid var(--c-line)}
.sb-more .sb-facts{margin-top:0}
.sb-more .sb-facts+.sb-facts{margin-top:8px}
@container ledger (max-width:420px){.sb-body{padding-left:8px}.sb-facts>:is(div,li){grid-template-columns:58px minmax(0,1fr) auto;column-gap:8px}}
`;
}
