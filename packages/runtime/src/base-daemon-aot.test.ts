import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";

// As in base-web-start, exercise the declaration without starting scout-base.
const source = readFileSync(new URL("./base-daemon.ts", import.meta.url), "utf8");
const tree = ts.createSourceFile("base-daemon.ts", source, ts.ScriptTarget.Latest, true);
const helper = tree.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === "sharedRuntimeEntry")!;
const js = ts.transpileModule(helper.getText(tree), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const entry = new Function("statSync", js + "\nreturn sharedRuntimeEntry;")(statSync);

test("shared runtime requires the flag, Bun 1.5+ and a sibling AOT file", () => {
  const dir = mkdtempSync(join(tmpdir(), "base-aot-"));
  try {
    for (const name of ["broker-daemon", "pairing-runtime-controller"]) {
      const path = join(dir, name + ".mjs");
      const artifact = join(dir, name + ".aot");
      writeFileSync(path, "");
      expect(entry(path, "1", "1.5.0")).toBe(path);
      writeFileSync(artifact, "");
      expect(entry(path, "0", "1.5.0")).toBe(path);
      expect(entry(path, "1", "1.4.4")).toBe(path);
      expect(entry(path, "1", "1.5.0")).toBe(artifact);
      expect(entry(path, "1", "2.0.0")).toBe(artifact);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
