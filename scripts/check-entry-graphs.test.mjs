import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { checkEntries, checkWildcardRatchet, countWildcardExports, unbudgetedFacades, valueSpecifiers } from "./check-entry-graphs.mjs";

const ENTRY = "packages/app/src/index.ts";

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), "scout-entry-graphs-"));
  t.after(() => rmSync(root, { recursive: true }));
  const all = {
    "packages/app/package.json": JSON.stringify({ name: "@openscout/app", exports: { ".": "./src/index.ts" } }),
    "packages/lib/package.json": JSON.stringify({
      name: "@openscout/lib",
      exports: { ".": { bun: "./src/index.ts", import: "./dist/index.js" }, "./deep": { import: "./dist/nested/deep.js" } },
    }),
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const check = (root, budget = {}) => checkEntries(root, [{ entry: ENTRY, maxFiles: 99, forbid: [], ...budget }]);

test("type-only imports and exports are ignored", () => {
  assert.deepEqual(valueSpecifiers(`
    import type { A } from "./a.js";
    import type * as B from "./b.js";
    import { type C, type D } from "./c.js";
    export type { E } from "./e.js";
    export type * from "./f.js";
    export { type G } from "./g.js";
    export const local = 1;
  `), []);
});

test("value imports and re-exports are counted, over several lines and with mixed types", () => {
  assert.deepEqual(valueSpecifiers(`
    import "./side-effect.js";
    import value from "./default.js";
    import * as space from "./namespace.js";
    import {
      type A, // a comment with from "./comment.js"
      b,
    } from "./mixed.js";
    import fallback, { type C } from "./default-and-type.js";
    export * from "./star.js";
    export * as named from "./named-star.js";
    export {
      d,
      type E,
    } from "./named.js";
  `), [
    "./side-effect.js", "./default.js", "./namespace.js", "./mixed.js", "./default-and-type.js",
    "./star.js", "./named-star.js", "./named.js",
  ]);
});

test("comments, strings and lazy imports are not edges", () => {
  assert.deepEqual(valueSpecifiers(`
    // import "./comment.js";
    /* export * from "./block.js"; */
    const text = \`
    import "./template.js";
    \`;
    const lazy = () => import("./lazy.js");
  `), []);
});

test("the graph follows workspace packages and cycles, and skips outside packages", (t) => {
  const root = fixture(t, {
    [ENTRY]: 'import "node:fs"; import "typescript"; import "./a"; import "@openscout/lib"; import "@openscout/lib/deep";',
    "packages/app/src/a/index.ts": 'export * from "../index.js"; import type { X } from "../types.js";',
    "packages/app/src/types.ts": "export type X = 1;",
    "packages/lib/src/index.ts": "export const lib = 1;",
    "packages/lib/src/nested/deep.ts": "export const deep = 1;",
  });
  const { failures, measured } = check(root, { maxFiles: 4 });
  assert.deepEqual(failures, []);
  assert.deepEqual([...measured[0].reached].sort(), [
    "packages/app/src/a/index.ts", ENTRY, "packages/lib/src/index.ts", "packages/lib/src/nested/deep.ts",
  ]);
});

test("a graph over maxFiles fails", (t) => {
  const root = fixture(t, { [ENTRY]: 'import "./a.js";', "packages/app/src/a.ts": "" });
  assert.deepEqual(check(root, { maxFiles: 2 }).failures, []);
  const { failures } = check(root, { maxFiles: 1 });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /loads 2 files, over its budget of 1/);
});

test("a forbidden file fails with its import chain, unless it is allowed", (t) => {
  const root = fixture(t, {
    [ENTRY]: 'import "./a.js";',
    "packages/app/src/a.ts": 'import "@openscout/lib";',
    "packages/lib/src/index.ts": "",
  });
  const { failures } = check(root, { forbid: ["packages/lib/"] });
  assert.equal(failures.length, 1);
  assert.match(failures[0], /forbidden packages\/lib\/: packages\/app\/src\/index\.ts -> packages\/app\/src\/a\.ts -> packages\/lib\/src\/index\.ts/);
  assert.deepEqual(check(root, { forbid: ["packages/lib/"], allow: ["packages/lib/src/index.ts"] }).failures, []);
});

test("an import that does not resolve is an error, not a smaller graph", (t) => {
  const root = fixture(t, { [ENTRY]: 'import "./missing.js";' });
  assert.throws(() => check(root), /cannot resolve \.\/missing\.js/);
});

test("the wildcard ratchet fails above and below its cap", () => {
  const count = countWildcardExports('export * from "./a.js";\nexport * from "./b.js";\nexport type * from "./c.js";\nexport * as d from "./d.js";\n// export * from "./e.js";\n');
  assert.equal(count, 2);
  assert.deepEqual(checkWildcardRatchet(count, { file: "index.ts", cap: 2 }), []);
  assert.match(checkWildcardRatchet(count, { file: "index.ts", cap: 1 })[0], /over the cap of 1/);
  assert.match(checkWildcardRatchet(count, { file: "index.ts", cap: 3 })[0], /Lower WILDCARD_RATCHET\.cap to 2/);
});

test("a facade without a budget fails", (t) => {
  const root = fixture(t, { "packages/runtime/src/facades/new.ts": "", "packages/runtime/src/facades/new.test.ts": "" });
  assert.deepEqual(unbudgetedFacades(root, []), ["packages/runtime/src/facades/new.ts: has no budget. Add it to ENTRY_BUDGETS."]);
  assert.deepEqual(unbudgetedFacades(root, [{ entry: "packages/runtime/src/facades/new.ts" }]), []);
});
