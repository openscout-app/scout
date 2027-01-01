/**
 * Freezes a play's references into text: the role file, the inputs and the
 * brief. Everything here is read once, and the bytes read are the bytes sent.
 */
import { lstat, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { PlayError, sha256Hex, type PlayDocument } from "./document.ts";

export interface FrozenRole {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
  readonly text: string;
}

export interface FrozenInput {
  readonly name: string;
  /** The text that replaces the placeholder. A file becomes its absolute path. */
  readonly value: string;
  readonly origin: "set" | "default";
  /** Present when the value names a file. The content is fingerprinted, not copied. */
  readonly file?: { readonly path: string; readonly sha256: string; readonly bytes: number };
}

export interface FrozenBrief {
  /** The first line of the body, for the title of each ask. */
  readonly title: string;
  readonly text: string;
  readonly sha256: string;
  readonly role?: FrozenRole;
  readonly inputs: readonly FrozenInput[];
}

const MAX_ROLE_BYTES = 64 * 1024;
const MAX_BRIEF_BYTES = 256 * 1024;
const PLACEHOLDER = /\{\{([^{}]*)\}\}/gu;

async function findRoleFile(role: string, playPath: string): Promise<string> {
  const nearest = join(dirname(playPath), ".agents", role, "instructions.md");
  for (let directory = dirname(playPath); ; directory = dirname(directory)) {
    const candidate = join(directory, ".agents", role, "instructions.md");
    const found = await lstat(candidate).catch(() => null);
    if (found) {
      // A link could point a shared play at any file this user can read.
      if (!found.isFile()) throw new PlayError(`The role "${role}" at ${candidate} is not a regular file.`);
      if (found.size > MAX_ROLE_BYTES) throw new PlayError(`The role "${role}" at ${candidate} is over ${MAX_ROLE_BYTES / 1024} KB.`);
      return candidate;
    }
    if (dirname(directory) === directory) break;
  }
  throw new PlayError(`There is no role "${role}". Scout looked for ${nearest}, then in each folder above it.`);
}

/** Reads one Markdown file as text. Nothing beside it is read, imported or run. */
async function freezeRole(role: string, playPath: string): Promise<FrozenRole> {
  const path = await findRoleFile(role, playPath);
  const bytes = await readFile(path);
  const text = bytes.toString("utf8").replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").trim();
  if (!text) throw new PlayError(`The role "${role}" at ${path} is empty.`);
  return { name: role, path, sha256: sha256Hex(bytes), text };
}

function looksLikePath(value: string): boolean {
  return /^(?:\/|\.\.?\/|~\/)\S*$/u.test(value);
}

async function freezeInput(name: string, value: string, origin: FrozenInput["origin"], cwd: string): Promise<FrozenInput> {
  if (origin === "default" || !value.trim() || value.includes("\n")) return { name, value, origin };
  const expanded = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  const path = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  const found = await stat(path).catch(() => null);
  if (!found?.isFile()) {
    if (looksLikePath(value) && !found) throw new PlayError(`Input ${name} names ${path}, which does not exist.`);
    return { name, value, origin };
  }
  const bytes = await readFile(path);
  return { name, value: path, origin, file: { path, sha256: sha256Hex(bytes), bytes: bytes.byteLength } };
}

export async function freezeBrief(
  play: PlayDocument,
  options: { playPath: string; cwd: string; set: Readonly<Record<string, string>> },
): Promise<FrozenBrief> {
  const declared = new Set(play.inputs.map((input) => input.name));
  const unknown = Object.keys(options.set).find((name) => !declared.has(name));
  if (unknown !== undefined) {
    throw new PlayError(`The play has no input "${unknown}". ${declared.size ? `Its inputs: ${[...declared].join(", ")}.` : "It takes no inputs."}`);
  }

  const inputs: FrozenInput[] = [];
  for (const input of play.inputs) {
    const given = Object.hasOwn(options.set, input.name) ? options.set[input.name] : undefined;
    const value = given ?? input.default;
    if (value === undefined || (input.default === undefined && !value.trim())) {
      throw new PlayError(`Input ${input.name} is required. Add --set ${input.name}="...".`);
    }
    inputs.push(await freezeInput(input.name, value, given === undefined ? "default" : "set", options.cwd));
  }

  const values = new Map(inputs.map((input) => [input.name, input.value]));
  const used = new Set<string>();
  // One pass: a value that contains {{name}} stays as the caller wrote it.
  const body = play.body.replace(PLACEHOLDER, (placeholder, inner: string) => {
    const name = inner.trim();
    const value = values.get(name);
    if (value === undefined) throw new PlayError(`The brief uses ${placeholder}, but inputs has no "${name}".`);
    used.add(name);
    return value;
  });
  const unused = play.inputs.find((input) => !used.has(input.name));
  if (unused) throw new PlayError(`Input ${unused.name} is declared, but the brief never uses {{${unused.name}}}.`);

  const role = play.role ? await freezeRole(play.role, options.playPath) : undefined;
  const text = [role?.text, body.trim(), play.returns].filter(Boolean).join("\n\n").trim();
  if (Buffer.byteLength(text) > MAX_BRIEF_BYTES) throw new PlayError(`The brief is over ${MAX_BRIEF_BYTES / 1024} KB.`);
  return { title: titleOf(body), text, sha256: sha256Hex(text), ...(role ? { role } : {}), inputs };
}

function titleOf(body: string): string {
  const first = body.split("\n").map((line) => line.replace(/^[#>\s*-]+/u, "").trim()).find(Boolean) ?? "Brief";
  return first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first;
}
