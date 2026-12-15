import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { isSkillFolderName, normalizeScoutLaunchableHarness, type ScoutSkillRunRequest, type ScoutSkillSummary } from "@openscout/protocol";

const harnessRoots = [".agents", ".claude", ".codex", ".cursor"] as const;
const headerLimit = 64 * 1024;

export function skillHarness(value?: string) {
  if (value === undefined) return undefined;
  const harness = normalizeScoutLaunchableHarness(value);
  if (!harness) throw new Error(`Unknown harness: ${value}. See scout runtimes.`);
  return harness;
}

function unquoteYamlDouble(raw: string): string | undefined {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return undefined;
  let out = "";
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") { out += ch; continue; }
    if (i + 1 >= raw.length - 1) return undefined;
    const next = raw[++i]!;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "\\" || next === '"' || next === "/") out += next;
    else if (next === "u" && i + 4 < raw.length - 1 && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 1, i + 5), 16));
      i += 4;
    } else return undefined;
  }
  return out;
}

function unquoteYamlSingle(raw: string): string | undefined {
  if (raw.length < 2 || raw[0] !== "'" || raw[raw.length - 1] !== "'") return undefined;
  const inner = raw.slice(1, -1);
  // Single quotes inside a single-quoted YAML scalar must be doubled (`''`).
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "'") {
      if (inner[i + 1] !== "'") return undefined;
      i += 1;
    }
  }
  return inner.replaceAll("''", "'");
}

function stripYamlPlainComment(raw: string): string {
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseSkillFrontmatter(text: string): Record<string, string> | undefined {
  const lines = text.split(/\r?\n/);
  const result: Record<string, string> = {};
  let index = 0;

  while (index < lines.length) {
    const rawLine = lines[index]!;
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) {
      index += 1;
      continue;
    }
    // Top-level mapping entries must not be indented or sequence items.
    if (/^\s/.test(rawLine) || rawLine.startsWith("-")) return undefined;

    const match = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/.exec(rawLine);
    if (!match) return undefined;
    const key = match[1]!;
    const remainder = match[2]!.trimStart();

    if (/^[|>][+-]?\d*(?:[ \t]+#.*)?$/.test(remainder) || /^[|>]\d+[+-]?(?:[ \t]+#.*)?$/.test(remainder)) {
      const style = remainder[0]!;
      const blockLines: string[] = [];
      index += 1;
      let baseIndent: number | null = null;
      while (index < lines.length) {
        const line = lines[index]!;
        if (!line.trim()) {
          blockLines.push("");
          index += 1;
          continue;
        }
        const indentMatch = /^( +)/.exec(line);
        if (!indentMatch) break;
        const indent = indentMatch[1]!.length;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(line.slice(baseIndent));
        index += 1;
      }
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
        blockLines.pop();
      }
      result[key] = style === ">" ? blockLines.join(" ").trim() : blockLines.join("\n").trim();
      continue;
    }

    if (remainder === "") {
      // Skip nested mapping/sequence blocks for keys other than name/description.
      index += 1;
      while (index < lines.length && (!lines[index]!.trim() || /^[ \t]/.test(lines[index]!))) {
        index += 1;
      }
      continue;
    }

    if (remainder[0] === '"') {
      const endQuote = remainder.match(/^("(?:\\.|[^"\\])*")(?:[ \t]+#.*)?$/);
      if (!endQuote) return undefined;
      const decoded = unquoteYamlDouble(endQuote[1]!);
      if (decoded === undefined) return undefined;
      result[key] = decoded;
    } else if (remainder[0] === "'") {
      const endQuote = remainder.match(/^('(?:''|[^'])*')(?:[ \t]+#.*)?$/);
      if (!endQuote) return undefined;
      const decoded = unquoteYamlSingle(endQuote[1]!);
      if (decoded === undefined) return undefined;
      result[key] = decoded;
    } else {
      const plain = stripYamlPlainComment(remainder);
      // Reject non-string flow collections or YAML booleans/nulls for name/description.
      if (/^[\[{]/.test(plain) || /^(?:null|~|true|false)$/i.test(plain)) {
        index += 1;
        continue;
      }
      result[key] = plain;
    }
    index += 1;
  }

  return result;
}

// Parse only a bounded frontmatter prefix. Neither a listing nor an ask
// imports the skill body or sends its scripts to the caller.
export async function readSkillDescription(file: string): Promise<string | undefined> {
  const info = await stat(file);
  if (!info.isFile() || info.size === 0) return;
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.min(info.size, headerLimit));
    const { bytesRead } = await handle.read(buffer);
    const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(buffer.toString("utf8", 0, bytesRead));
    if (!match) return;
    const header = parseSkillFrontmatter(match[1]!);
    if (!header || typeof header.name !== "string" || typeof header.description !== "string") return;
    // Frontmatter remains portable; the enclosing folder is the stable reference.
    if (header.name.trim()) return header.description.trim().replace(/\s+/g, " ") || undefined;
  } finally { await handle.close(); }
}

function absent(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

async function checkedSkillRoot(parent: string, create = false): Promise<string> {
  const root = join(parent, "skills");
  for (const dir of [parent, root]) {
    if (create) {
      try { await mkdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    try {
      if (!(await lstat(dir)).isDirectory()) throw new Error(`Scout needs a plain directory at ${dir}, not a link or file.`);
    } catch (error) { if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; }
  }
  return root;
}

// Only individual registrations may be pointers. Refuse to mistake a symlink
// to a harness root for the user-owned Scout directory, even during authoring.
export async function scoutSkillRoot(home: string, create = false): Promise<string> {
  return checkedSkillRoot(join(home, ".openscout"), create);
}

/** Legacy ~/.scout/skills read fallback until `scout home migrate` runs. */
export async function legacyScoutSkillRoot(home: string): Promise<string> {
  return checkedSkillRoot(join(home, ".scout"), false);
}

export async function scoutSkillReadRoots(home: string): Promise<string[]> {
  return [await scoutSkillRoot(home), await legacyScoutSkillRoot(home)];
}

async function summarize(root: string, name: string, registered: boolean): Promise<ScoutSkillSummary | undefined> {
  const entry = join(root, name);
  try {
    const info = await lstat(entry);
    if (!info.isDirectory() && !info.isSymbolicLink()) return;
    const directory = await realpath(entry), path = await realpath(join(directory, "SKILL.md"));
    const description = await readSkillDescription(path);
    if (description) return { name, description, path, directory, source: !registered ? "unregistered" : info.isSymbolicLink() ? "linked" : "personal" };
  } catch (error) { if (!absent(error)) throw error; }
}

export class SkillLookupError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export async function registeredSkill(home: string, name: string): Promise<ScoutSkillSummary> {
  if (!isSkillFolderName(name)) throw new SkillLookupError(400, "invalid_skill_name", "Use a registered skill folder name, not a path.");
  for (const root of await scoutSkillReadRoots(home)) {
    const skill = await summarize(root, name, true);
    if (skill) return skill;
  }
  throw new SkillLookupError(404, "skill_not_found", `No skill named ${name} is registered on this machine. Use scout skills or scout skills add <path>.`);
}

export async function listSkills(home: string, all = false): Promise<ScoutSkillSummary[]> {
  const out: ScoutSkillSummary[] = [], known = new Set<string>(), registeredNames = new Set<string>();
  const registeredRoots = await scoutSkillReadRoots(home);
  const roots = [...registeredRoots, ...(all ? harnessRoots.map(dir => join(home, dir, "skills")) : [])];
  for (const [index, root] of roots.entries()) {
    const isRegistered = index < registeredRoots.length;
    let names: string[];
    try { names = await readdir(root); } catch (error) { if (absent(error)) continue; throw error; }
    for (const name of names.sort()) {
      if (!isSkillFolderName(name)) continue;
      if (isRegistered && registeredNames.has(name)) continue;
      const skill = await summarize(root, name, isRegistered);
      // Two explicitly registered aliases remain usable by their own names;
      // primary ~/.openscout/skills wins over legacy ~/.scout/skills for the same name.
      // Suppress duplicate physical folders only in the read-only inventory.
      if (skill && (isRegistered || !known.has(skill.directory))) {
        out.push(skill);
        known.add(skill.directory);
        if (isRegistered) registeredNames.add(name);
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function skillBrief(skill: ScoutSkillSummary, brief: string): string {
  return `For this ask only, use the Scout skill ${JSON.stringify(skill.name)}. Read ${JSON.stringify(skill.path)} on this machine. Resolve its scripts and assets relative to ${JSON.stringify(skill.directory)}. Do not install it for other sessions. If it is unavailable, ask rather than substituting another skill.\n\nBrief:\n${brief}`;
}

/** Normalize the route without consulting the filesystem; receipt retries can
 * still succeed after the skill is renamed. */
export function skillRunInput(input: ScoutSkillRunRequest) {
  const { name, brief } = input;
  if (!isSkillFolderName(name)) throw new SkillLookupError(400, "invalid_skill_name", "Use a registered skill folder name, not a path.");
  if (!brief?.trim()) throw new Error("A skill needs a brief.");
  const target = input.target ?? {};
  const harness = skillHarness(target.harness);
  if (target.host && !target.project) throw new Error(`Specify --project for host ${target.host}.`);
  if (!target.host && !isAbsolute(target.project ?? "") && !isAbsolute(input.currentDirectory ?? "")) {
    throw new Error("Specify an absolute target project or the caller's absolute currentDirectory.");
  }
  const project = target.host || isAbsolute(target.project ?? "") ? target.project! : resolve(input.currentDirectory!, target.project ?? ".");
  return { name, target: { ...target, harness, project } };
}
