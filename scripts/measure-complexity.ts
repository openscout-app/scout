import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");

const pkgRoot = path.join(process.cwd(), "packages");
const pkgs = fs.readdirSync(pkgRoot).filter(d => fs.statSync(path.join(pkgRoot, d)).isDirectory()).sort();

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === "dist" || ent.name === ".build" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function measureFile(file: string) {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  let loc = 0;
  for (const l of lines) {
    const t = l.trim();
    if (t && !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*") && !t.startsWith("*/")) loc++;
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  let branches = 0;
  let anyCount = 0;
  let nonNullCount = 0;
  function visit(n: ts.Node) {
    switch (n.kind) {
      case ts.SyntaxKind.IfStatement:
      case ts.SyntaxKind.ConditionalExpression:
      case ts.SyntaxKind.CaseClause:
      case ts.SyntaxKind.CatchClause:
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.WhileStatement:
      case ts.SyntaxKind.DoStatement:
        branches++;
        break;
      case ts.SyntaxKind.BinaryExpression: {
        const op = (n as ts.BinaryExpression).operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
          branches++;
        }
        break;
      }
      case ts.SyntaxKind.AnyKeyword:
        anyCount++;
        break;
      case ts.SyntaxKind.NonNullExpression:
        nonNullCount++;
        break;
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
  return { loc, branches, anyCount, nonNullCount };
}

let tFiles = 0, tLoc = 0, tBr = 0, tAny = 0, tNN = 0, tTestLoc = 0;
console.log("package | src_files | src_loc | src_branches | any | non_null | test_loc");
for (const pkg of pkgs) {
  const files = walk(path.join(pkgRoot, pkg));
  let sFiles = 0, sLoc = 0, sBr = 0, sAny = 0, sNN = 0, testLoc = 0;
  for (const f of files) {
    const m = measureFile(f);
    if (/\.(test|spec)\.(ts|tsx)$/.test(f) || f.includes("/__tests__/") || f.includes("/testing/")) {
      testLoc += m.loc;
    } else {
      sFiles++; sLoc += m.loc; sBr += m.branches; sAny += m.anyCount; sNN += m.nonNullCount;
    }
  }
  tFiles += sFiles; tLoc += sLoc; tBr += sBr; tAny += sAny; tNN += sNN; tTestLoc += testLoc;
  console.log([pkg, sFiles, sLoc, sBr, sAny, sNN, testLoc].join(" | "));
}
console.log(["TOTAL", tFiles, tLoc, tBr, tAny, tNN, tTestLoc].join(" | "));