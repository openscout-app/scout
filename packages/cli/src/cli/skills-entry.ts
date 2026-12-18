import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

const id = "scout-skills";
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

// Install only the catalog entry point. Never register it as a procedure or
// replace a different native skill when setup is repeated.
export async function installSkillEntry(home: string) {
  const source = await readFile(new URL(import.meta.resolve("#scout-skills-entry")), "utf8");
  const roots = [".agents", ".claude", ".codex", ".cursor"].map(h => join(home, h, "skills"));
  const catalogs = [join(home, ".openscout", "skills"), join(home, ".scout", "skills")];
  const resolvedRoots: string[] = [];
  for (const root of roots) {
    await mkdir(root, { recursive: true });
    const actual = await realpath(root);
    for (const catalog of catalogs) {
      const privateRoot = await realpath(catalog).catch(error => { if (code(error) !== "ENOENT") throw error; });
      if (actual === privateRoot || (privateRoot && actual.startsWith(privateRoot + sep))) {
        throw new Error(`Keep the harness folder ${root} separate from the Scout catalog.`);
      }
    }
    resolvedRoots.push(actual);
  }
  const dir = join(roots[0]!, id), path = join(dir, "SKILL.md"), canonical = join(resolvedRoots[0]!, id);
  if (await mkdir(dir, { recursive: true })) {
    await writeFile(path, source, { flag: "wx" });
  } else if (!(await lstat(dir)).isDirectory() || !(await lstat(path).catch(() => null))?.isFile()
    || !await matchesOrRefreshesEntry(path, source)) {
    throw new Error(`Another entry exists at ${dir}. Compare it before installing; it was not replaced.`);
  }

  const links = roots.slice(1).map(root => join(root, id));
  for (const [index, link] of links.entries()) {
    try { await symlink(relative(resolvedRoots[index + 1]!, canonical), link, "dir"); }
    catch (error) {
      if (code(error) !== "EEXIST") throw error;
      if (await realpath(link).catch(() => null) !== canonical) {
        throw new Error(`Another entry exists at ${link}. It was not replaced. Resolve the conflict and rerun scout skills setup.`);
      }
    }
  }
  return { path, links };
}

// The 0.10.2 catalog entry shipped without the feedback paragraph. Only an
// explicit skills setup may append it to that exact unmodified version.
const priorEntryDigest = "e74c2d45ac26c5b8c60afdf0f03e7622918e224905a4d7ff54f4a6d9b348dac2";

async function matchesOrRefreshesEntry(path: string, source: string): Promise<boolean> {
  const installed = await readFile(path, "utf8");
  if (installed === source) return true;
  if (createHash("sha256").update(installed).digest("hex") !== priorEntryDigest || !source.startsWith(installed)) return false;
  const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || await file.readFile("utf8") !== installed) return false;
    const suffix = Buffer.from(source.slice(installed.length));
    // A positional write also keeps concurrent setup runs from appending twice.
    const { bytesWritten } = await file.write(suffix, 0, suffix.length, stat.size);
    return bytesWritten === suffix.length;
  } finally {
    await file.close();
  }
}
