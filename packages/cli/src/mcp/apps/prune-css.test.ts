import { describe, expect, test } from "bun:test";
import { classUsage, pruneCss, requiredClasses } from "./prune-css";

describe("requiredClasses", () => {
  test("collects every class outside functional pseudo classes and attribute selectors", () => {
    expect(requiredClasses(".row.selected > .chev")).toEqual(["row", "selected", "chev"]);
    expect(requiredClasses(".btn:not(.btn-active)")).toEqual(["btn"]);
    expect(requiredClasses(".btn:has(.label-wide)")).toEqual(["btn"]);
    expect(requiredClasses('a[href$=".pdf"]')).toEqual([]);
    expect(requiredClasses(":root[data-theme=\"light\"]")).toEqual([]);
  });
});

describe("classUsage", () => {
  test("finds literal class names", () => {
    const used = classUsage('el.innerHTML = `<div class="ledger-row selected">`;');
    expect(used("ledger-row")).toBe(true);
    expect(used("selected")).toBe(true);
    expect(used("cp-shell")).toBe(false);
  });

  test("finds classes that the script builds from a prefix or a suffix", () => {
    const used = classUsage('const a = `tone-${tone}`; const b = "dot-" + state; const c = kind + "-badge";');
    expect(used("tone-ok")).toBe(true);
    expect(used("dot-live")).toBe(true);
    expect(used("tool-badge")).toBe(true);
    expect(used("chip-copied")).toBe(false);
  });
});

describe("pruneCss", () => {
  test("drops rules whose classes never occur and keeps the rest verbatim", () => {
    const css = `
:root { --ink: #111; }
html, body { color: var(--ink); }
.ledger-row {
  display: grid;
}
.cp-shell { display: flex; }
[hidden] { display: none !important; }
`;
    const out = pruneCss(css, 'class="ledger-row"');
    expect(out).toContain(":root { --ink: #111; }");
    expect(out).toContain("html, body { color: var(--ink); }");
    expect(out).toContain(".ledger-row {\n  display: grid;\n}");
    expect(out).toContain("[hidden] { display: none !important; }");
    expect(out).not.toContain("cp-shell");
  });

  test("keeps both themes for referenced colors and drops unused card colors", () => {
    const light = ":root{--c-ink:var(--color-text,black);--c-ok:var(--color-success,green);}";
    const dark = ':root[data-theme="dark"]{--c-ink:var(--color-text,white);--c-ok:var(--color-success,lime);}';
    const css = light + dark + "body{color:var( --c-ink)}.done{color:var(--c-ok)}";
    const out = pruneCss(css, "");
    expect(out).toContain("--c-ink:var(--color-text,black)");
    expect(out).toContain("--c-ink:var(--color-text,white)");
    expect(out).not.toContain("--c-ok");
    expect(pruneCss(css, 'prefix = "--c-"')).toContain(light + dark);
  });

  test("keeps only the matching selectors of a list", () => {
    const out = pruneCss(".a, .cp-shell, .b { color: red; }", 'class="a b"');
    expect(out).toBe(".a, .b { color: red; }");
  });

  test("drops a media query whose rules are all gone, and keeps one with a match", () => {
    const css = "@media (max-width: 520px) {\n  .cp-shell { padding: 0; }\n}\n@media (max-width: 520px) {\n  .a { padding: 0; }\n  .cp-rail { padding: 0; }\n}";
    const out = pruneCss(css, 'class="a"');
    expect(out.trim()).toBe("@media (max-width: 520px) {\n  .a { padding: 0; }\n}");
  });

  test("keeps a comment with the rules that follow it", () => {
    const css = "/* Radar */\n.radar { color: red; }\n/* Control plane */\n.cp-shell { color: blue; }\n.cp-rail { color: blue; }";
    const out = pruneCss(css, 'class="radar"');
    expect(out).toBe("/* Radar */\n.radar { color: red; }");
  });

  test("drops keyframes that no kept rule uses", () => {
    const css = "@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }\n@keyframes shimmer { to { opacity: 0; } }\n.dot { animation: pulse 2s infinite; }\n.cp-launch { animation: shimmer 1s; }";
    const out = pruneCss(css, 'class="dot"');
    expect(out).toContain("@keyframes pulse");
    expect(out).not.toContain("@keyframes shimmer");
    expect(out).not.toContain("cp-launch");
  });

  test("does not split on commas inside strings or functions", () => {
    const css = '.a:is(.b, .c), .d::after { content: "x, y"; }';
    expect(pruneCss(css, 'class="a"')).toBe('.a:is(.b, .c) { content: "x, y"; }');
  });
});
