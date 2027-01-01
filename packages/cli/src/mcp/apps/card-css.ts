/**
 * The stylesheet every Scout MCP App card shares.
 *
 * Inside an MCP Apps host the host's style variables (`--color-*`, `--font-*`,
 * `--border-radius-*`) decide colour, type and corners. Hosts that send none
 * get the Scout app's graphite palette from scout-theme.json. Cards draw on a
 * transparent background, so they sit on the host's own surface.
 */
import theme from "./scout-theme.json";

type Mode = "dark" | "light";

function tokens(mode: Mode, usage: string): string {
  const t = theme.modes[mode];
  const dark = mode === "dark";
  const mix = (color: string, pct: number, over = "transparent") => `color-mix(in srgb,${color} ${pct}%,${over})`;
  const values: Record<string, string> = {
    "--c-bg": `var(--color-background-primary,${t.card})`,
    "--c-ink": `var(--color-text-primary,${t.ink})`,
    "--c-muted": `var(--color-text-secondary,${t.muted})`,
    "--c-faint": `var(--color-text-tertiary,${mix(t.muted, dark ? 55 : 62, t.canvas)})`,
    "--c-line": `var(--color-border-tertiary,${mix(t.border, dark ? 55 : 48)})`,
    "--c-line2": `var(--color-border-secondary,${mix(t.border, dark ? 90 : 85)})`,
    "--c-inset": `var(--color-background-secondary,${mix(t.ink, dark ? 5 : 3.5, t.card)})`,
    "--c-ok": `var(--color-text-success,${t.ok})`,
    "--c-warn": `var(--color-text-warning,${t.warn})`,
    "--c-bad": `var(--color-text-danger,${t.error})`,
  };
  return Object.entries(values)
    .filter(([name]) => usage.includes(name))
    .map(([name, value]) => `${name}:${value};`).join("");
}

// Emit the same palette in both modes, limited to colors used by the
// surviving rules or the card script. Keep host style overrides intact.
export function cardThemeCss(usage: string): string {
  return `:root{${tokens("light", usage)}color-scheme:light}
:root[data-theme="dark"]{${tokens("dark", usage)}color-scheme:dark}`;
}

export function cardCss(): string {
  return `
:root{--sans:var(--font-sans,"Geist",-apple-system,BlinkMacSystemFont,"Inter",system-ui,sans-serif);
--mono:var(--font-mono,"Geist Mono",ui-monospace,"SF Mono",Menlo,monospace);
--c-hover:color-mix(in srgb,var(--c-ink) 5%,transparent);
--fs:13px;--rh:30px;--bh:26px;--br:var(--border-radius-md,6px)}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent}
html{scrollbar-width:none}
html::-webkit-scrollbar{display:none}
body{font:var(--fs)/1.45 var(--sans);font-feature-settings:"ss01","cv11";font-variant-numeric:tabular-nums;color:var(--c-ink);-webkit-font-smoothing:antialiased}
[hidden]{display:none!important}
.card{padding:2px 4px 6px;min-width:0;max-width:960px}
.c-hd{display:flex;align-items:center;gap:10px;height:30px;padding:0 2px;border-bottom:1px solid var(--c-line);min-width:0}
.scout-mark{width:16px;height:16px;flex:none;color:var(--c-ink);opacity:.9}
.c-name{font-size:13px;font-weight:500;white-space:nowrap}
.c-scope{font-size:12px;color:var(--c-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.c-fresh{margin-left:auto;padding-left:8px;font-size:12px;color:var(--c-muted);white-space:nowrap}
.c-grp{font-size:11px;font-weight:500;color:var(--c-muted);margin:10px 0 2px;display:flex;gap:6px}
.c-grp span{font-weight:400;color:var(--c-faint)}
.c-row{display:grid;grid-template-columns:12px minmax(0,1fr) auto;column-gap:9px;align-items:center;min-height:var(--rh);border-top:1px solid var(--c-line);padding:3px 6px;margin:0 -4px;border-radius:6px;transition:background .12s}
.c-hd+.c-row,.c-tabs+.c-row,.c-grp+.c-row{border-top-color:transparent}
.c-tall{align-items:start;padding-block:5px}
.c-tall .c-dot{margin-top:6px}
.c-pick{cursor:pointer}
.c-pick:hover,.c-row.sel{background:var(--c-hover);border-top-color:transparent}
:is(.c-pick:hover,.c-row.sel)+.c-row{border-top-color:transparent}
.c-dot{width:7px;height:7px;border-radius:50%;justify-self:center;background:transparent;box-shadow:inset 0 0 0 1.25px var(--c-line2)}
.c-dot.need{background:var(--c-warn);box-shadow:none}
.c-dot.work{background:transparent;box-shadow:inset 0 0 0 1.6px var(--c-ink)}
.c-dot.bad{background:var(--c-bad);box-shadow:none}
.c-dot.done{background:transparent;box-shadow:inset 0 0 0 1.25px var(--c-muted)}
.c-dot.off{background:transparent;box-shadow:inset 0 0 0 1.25px var(--c-line2)}
.c-main{min-width:0}
.c-row:not(.c-tall) .c-main{display:flex;align-items:baseline;gap:8px}
.c-row:not(.c-tall) .c-m{margin-left:auto;max-width:46%}
.c-t{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.c-m{color:var(--c-muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.c-ask{font-size:12px;line-height:17px;color:var(--c-ink);border-left:2px solid color-mix(in srgb,var(--c-warn) 55%,transparent);padding:1px 0 1px 8px;margin-top:3px;overflow-wrap:anywhere;white-space:pre-wrap}
.c-age{font-size:12px;color:var(--c-muted);white-space:nowrap}
.c-tall .c-age{align-self:start;padding-top:1px}
.c-more{font-size:12px;color:var(--c-muted);border-top:1px solid var(--c-line);padding:6px 2px 0;margin-top:2px}
.c-ft{display:flex;align-items:center;gap:8px;margin-top:8px;padding-top:6px;border-top:1px solid var(--c-line);flex-wrap:wrap}
.c-note{font-size:12px;color:var(--c-muted);margin-right:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.c-acts{display:flex;gap:6px;margin-left:auto}
.c-build{font:11px var(--mono);color:var(--c-muted)}
.c-build.stale{color:var(--c-warn)}
.c-btn{font:inherit;font-size:12px;font-weight:500;min-height:var(--bh);padding:0 10px;border-radius:var(--br);border:1px solid var(--c-line2);background:transparent;color:var(--c-ink);cursor:pointer;white-space:nowrap}
.c-btn:hover:not([disabled]){background:var(--c-hover)}
.c-btn.pri{background:var(--c-ink);color:var(--c-bg);border-color:transparent}
.c-btn.pri:hover:not([disabled]){opacity:.88;background:var(--c-ink)}
.c-btn[disabled]{opacity:.45;cursor:default}
.c-btn:focus-visible,.c-pick:focus-visible,.c-tab:focus-visible{outline:2px solid var(--c-muted);outline-offset:1px}
.c-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:10px 0 2px}
.c-stat{min-width:0;border-top:1px solid var(--c-line);padding-top:6px}
.c-stat b{display:block;font:500 18px/1.25 var(--sans);font-variant-numeric:tabular-nums}
.c-stat span{display:block;font-size:11px;color:var(--c-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.c-stat.need b{color:var(--c-warn)}
.c-title{font-size:14px;font-weight:500;margin:8px 0 2px;overflow-wrap:anywhere}
.c-kv{display:grid;grid-template-columns:72px minmax(0,1fr);gap:4px 10px;margin:8px 0 0;font-size:12px}
.c-kv dt{color:var(--c-muted)}
.c-kv dd{margin:0;min-width:0;overflow-wrap:anywhere}
.c-steps{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px;margin:10px 0 4px}
.c-step{font-size:11px;color:var(--c-faint);padding-top:6px;border-top:2px solid var(--c-line2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.c-step.done{color:var(--c-muted);border-top-color:var(--c-muted)}
.c-step.now{color:var(--c-ink);border-top-color:var(--c-ink)}
.c-step.bad{color:var(--c-bad);border-top-color:var(--c-bad)}
.c-tabs{display:flex;flex-wrap:wrap;gap:2px;margin:8px 0 4px;background:var(--c-inset);border-radius:var(--br);padding:2px;width:max-content;max-width:100%}
.c-tab{font:inherit;font-size:12px;border:0;background:transparent;color:var(--c-muted);padding:3px 9px;border-radius:5px;cursor:pointer;white-space:nowrap}
.c-tab[aria-pressed="true"]{background:var(--c-bg);color:var(--c-ink);font-weight:500;box-shadow:0 0 0 1px var(--c-line2)}
.c-tab b{font-weight:500;font-size:11px;color:var(--c-muted);margin-left:4px}
.c-opts{margin:8px 0 0;padding-left:20px;color:var(--c-muted);font-size:12px}
.c-opts li{margin:3px 0;overflow-wrap:anywhere}
.c-opts b{color:var(--c-ink);font-weight:500}
.c-q{margin:8px 0 0;font-size:13px;overflow-wrap:anywhere}
.c-ctx{color:var(--c-muted);margin:4px 0 0;font-size:12px;overflow-wrap:anywhere}
.c-code{font:12px/1.5 var(--mono);background:var(--c-inset);border-radius:var(--br);padding:8px 10px;margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;max-height:9.5em;overflow:hidden}
.c-shot{display:block;width:100%;margin:8px 0 0;border-radius:var(--br);border:1px solid var(--c-line);background:var(--c-inset)}
.c-cap{font-size:12px;color:var(--c-muted);margin-top:6px;overflow-wrap:anywhere}
.c-empty{font-size:12px;color:var(--c-muted);padding:8px 2px 2px;overflow-wrap:anywhere}
.c-empty b{font-size:13px;color:var(--c-ink);font-weight:500;display:block;margin-bottom:2px}
.c-cmd{font:12px var(--mono);background:var(--c-inset);border-radius:var(--br);padding:7px 10px;margin:8px 0 0;overflow-wrap:anywhere}
.c-sel{user-select:all;-webkit-user-select:all}
.c-read{margin:6px 0 0;font-size:12px;color:var(--c-muted);border-top:1px solid var(--c-line);padding-top:6px;overflow-wrap:anywhere}
.c-read code{font:11px var(--mono);color:var(--c-ink)}
.c-form{display:flex;gap:8px;margin-top:8px}
.c-input{flex:1;min-width:0;font:inherit;font-size:12px;min-height:var(--bh);padding:0 10px;border-radius:var(--br);border:1px solid var(--c-line2);background:transparent;color:var(--c-ink)}
.c-input::placeholder{color:var(--c-faint)}
.c-input:focus-visible{outline:2px solid var(--c-muted);outline-offset:1px}
.c-link-fallback{font-size:12px;color:var(--c-muted);margin-top:6px;overflow-wrap:anywhere}
.c-link-fallback .c-sel{font:11px var(--mono);color:var(--c-ink)}
.c-skel{margin-top:4px}
.c-skrow{display:grid;grid-template-columns:12px minmax(0,1fr) 36px;gap:9px;align-items:center;min-height:var(--rh);border-top:1px solid var(--c-line)}
.c-skrow:first-child{border-top-color:transparent}
.c-sk{height:10px;border-radius:5px;background:var(--c-line2);opacity:.6}
.c-sk.s{width:40%}.c-sk.m{width:68%}.c-sk.l{width:86%}
.c-skdot{width:7px;height:7px;border-radius:50%}
.c-skage{width:28px}
@media (prefers-reduced-motion:no-preference){.c-sk{animation:c-pulse 1.6s ease-in-out infinite}@keyframes c-pulse{50%{opacity:.3}}}
@media (pointer:coarse){:root{--rh:44px;--bh:40px}}
`;
}
