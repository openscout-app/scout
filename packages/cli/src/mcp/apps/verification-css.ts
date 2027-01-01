/** Uses the host palette and keeps all details in flow at inline widths. */
export function verificationCss(): string {
  return `
.v-body{container-type:inline-size;padding:10px 2px 2px;overflow-wrap:anywhere}
.v-lead{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:2px 10px}
.v-lead strong{font-size:15px;font-weight:550;letter-spacing:-.015em}
.v-meta{color:var(--c-muted);font-size:12px;line-height:1.5}
.v-meta b{color:var(--c-ink);font-weight:500}
.v-head{margin-top:1px}
.v-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(28px,100%),1fr));gap:5px;margin:11px 0}
.v-cell{appearance:none;cursor:pointer;border:0;border-radius:5px;padding:0;min-width:0;min-height:27px;background:color-mix(in srgb,var(--v-color) 13%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--v-color) 27%,transparent);color:var(--v-color);font:600 14px/1 var(--sans);--v-color:var(--c-ok)}
.v-cell[data-result="Failed"]{--v-color:var(--c-bad);font-size:17px}
.v-cell[data-result="Unbound"]{--v-color:var(--c-warn)}
.v-grid[data-old="true"] .v-cell{--v-color:var(--c-muted)}
.v-cell:hover{background:color-mix(in srgb,var(--v-color) 23%,transparent)}
.v-cell[aria-pressed="true"]{outline:1.5px solid var(--v-color);outline-offset:1px}
.v-cell:focus-visible,.v-trail select:focus-visible{outline:2px solid var(--c-ink);outline-offset:1px}
.v-record,.v-request{border-radius:var(--br);background:var(--c-inset);padding:8px 11px;overflow-wrap:anywhere}
.v-request{font-size:12px;margin-top:6px}
.v-record code{display:block;padding:3px 0;white-space:pre-wrap;font:12px/1.5 var(--mono)}
.v-trail{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:5px;margin-top:9px;color:var(--c-muted);font-size:12px}
.v-trail select{background:var(--c-bg);border:1px solid var(--c-line);border-radius:6px;min-width:0;max-width:100%;margin:0;padding:4px;cursor:pointer;color:var(--c-ink);font:inherit}
@container (max-width:360px){.v-trail select{width:100%}.v-lead{align-items:start;flex-direction:column}}
.c-acts{flex-wrap:wrap;justify-content:end}
`;
}
