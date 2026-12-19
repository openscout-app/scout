import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

// --isolate separates JS realms, not the process-wide descriptor table. These
// suites deliberately require second-spawn reuse and must not inherit late FD
// activity from unrelated files. All assertions still run; nothing is skipped.
export const QUIET_PROCESS_FILES = [
  "src/cli/extension-async-io.test.ts",
  "src/cli/extension-context-reclaim.test.ts",
  "src/cli/extension-context.test.ts",
  "src/cli/extension-numeric-spike.test.ts",
] as const;

// Four workers finish the main batch in a fraction of the serial time. More add
// little and load the host enough to slow timing-sensitive tests.
export const SOURCE_TEST_WORKERS = 4;

export function sourceTestFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && /[._](?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) files.push(path);
    }
  };
  visit("src");
  return files.sort();
}
export function sourceTestPlan(files: readonly string[]): string[][] {
  if (!files.length || new Set(files).size !== files.length) throw Error("empty/duplicate CLI unit selection");
  for (const file of QUIET_PROCESS_FILES) if (!files.includes(file)) throw Error(`missing quiet-process suite: ${file}`);
  const ordinary = files.filter(file => !(QUIET_PROCESS_FILES as readonly string[]).includes(file));
  return [...(ordinary.length ? [ordinary] : []), ...QUIET_PROCESS_FILES.map(file => [file])];
}
if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  for (const files of sourceTestPlan(sourceTestFiles(root))) {
    console.log(JSON.stringify({event:"cli-unit-process",files,version:Bun.version,revision:Bun.revision}));
    const child = Bun.spawn([process.execPath, "test", files.length > 1 ? `--parallel=${SOURCE_TEST_WORKERS}` : "--isolate", ...files.map(file => `./${file}`)], {
      cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    const code = await child.exited;
    if (code !== 0) process.exit(code || 1);
  }
}
