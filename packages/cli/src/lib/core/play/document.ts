/**
 * A play: one Markdown file that saves a Scout collaboration.
 *
 * The frontmatter names who takes part and what comes back. The body is the
 * brief every participant receives. The key set is closed: an unknown key is an
 * error, so a play never carries an instruction Scout silently ignores.
 */
import { createHash } from "node:crypto";

import { parseDocument } from "yaml";

export class PlayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlayError";
  }
}

export interface PlayExpectation {
  readonly harness?: string;
  readonly model?: string;
  readonly nativeSession?: string;
}

export type PlayContinuity = "continue" | "fresh";

/** Who takes part, by reference. `agent` continues a session; `profile` starts one. */
export type PlayParticipant = {
  readonly label: string;
  readonly expect: PlayExpectation;
} & (
  | { readonly continuity: "continue"; readonly agent: string }
  | { readonly continuity: "fresh"; readonly profile: string }
);

export interface PlayInput {
  readonly name: string;
  /** Absent when the caller must supply the value. */
  readonly default?: string;
}

export interface PlayDocument {
  readonly name: string;
  readonly description?: string;
  readonly version: 1;
  readonly mode: "panel";
  readonly role?: string;
  readonly participants: readonly PlayParticipant[];
  readonly require: "all";
  readonly synthesize: "none";
  readonly independent: true;
  readonly inputs: readonly PlayInput[];
  readonly returns?: string;
  readonly body: string;
  /** SHA-256 of the file's bytes. */
  readonly sha256: string;
  /** The file's exact text, kept in the run receipt. */
  readonly source: string;
}

const PLAY_KEYS = [
  "name", "description", "version", "mode", "role", "participants", "require",
  "synthesize", "independent", "inputs", "returns", "sources",
] as const;
const PARTICIPANT_KEYS = ["agent", "profile", "continuity", "expect"] as const;
const EXPECT_KEYS = ["harness", "model", "nativeSession"] as const;
const INPUT_KEYS = ["default"] as const;

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
const MAX_PLAY_BYTES = 256 * 1024;

type Mapping = Record<string, unknown>;

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapping(value: unknown, where: string): Mapping {
  if (!isMapping(value)) throw new PlayError(`${where} must be a map of keys to values.`);
  return value;
}

function closedKeys(value: Mapping, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new PlayError(`Unknown key "${key}" in ${where}. Known keys: ${allowed.join(", ")}.`);
    }
  }
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new PlayError(`${where} must be non-empty text${typeof value === "number" || typeof value === "boolean" ? "; put it in quotes" : ""}.`);
  }
  return value.trim();
}

function optionalText(value: unknown, where: string): string | undefined {
  return value === undefined ? undefined : text(value, where);
}

/** A key with one value in this version. The value may be left out, never changed. */
function only<T extends string | number | boolean>(value: unknown, expected: T, key: string): T {
  if (value !== undefined && value !== expected) {
    throw new PlayError(`${key}: ${JSON.stringify(value)} is not supported. Plays version 1 supports only ${key}: ${expected}.`);
  }
  return expected;
}

function parseExpectation(value: unknown, where: string): PlayExpectation {
  if (value === undefined) return {};
  const raw = mapping(value, where);
  closedKeys(raw, EXPECT_KEYS, where);
  const harness = optionalText(raw.harness, `${where}.harness`);
  const model = optionalText(raw.model, `${where}.model`);
  const nativeSession = optionalText(raw.nativeSession, `${where}.nativeSession`);
  return {
    ...(harness ? { harness } : {}),
    ...(model ? { model } : {}),
    ...(nativeSession ? { nativeSession } : {}),
  };
}

function reference(value: unknown, where: string): string {
  const id = text(value, where).replace(/^@/u, "");
  if (!REFERENCE_PATTERN.test(id)) throw new PlayError(`${where} "${id}" is not a Scout id or profile name.`);
  return id;
}

function parseParticipant(label: string, value: unknown): PlayParticipant {
  const where = `participants.${label}`;
  if (!NAME_PATTERN.test(label)) {
    throw new PlayError(`Participant label "${label}" must start with a letter and use only letters, digits, "-" and "_".`);
  }
  const raw = mapping(value, where);
  closedKeys(raw, PARTICIPANT_KEYS, where);
  const expect = parseExpectation(raw.expect, `${where}.expect`);
  if ((raw.agent === undefined) === (raw.profile === undefined)) {
    throw new PlayError(`${where} needs exactly one of agent (an existing Scout agent) or profile (a new session).`);
  }
  if (raw.agent !== undefined) {
    if (raw.continuity !== "continue") throw new PlayError(`${where} names an agent, so it needs continuity: continue.`);
    return { label, expect, continuity: "continue", agent: reference(raw.agent, `${where}.agent`) };
  }
  if (raw.continuity !== "fresh") throw new PlayError(`${where} names a profile, so it needs continuity: fresh.`);
  if (expect.nativeSession) {
    throw new PlayError(`${where}.expect.nativeSession cannot be set: a fresh session has no id until it starts.`);
  }
  return { label, expect, continuity: "fresh", profile: reference(raw.profile, `${where}.profile`) };
}

function parseInput(name: string, value: unknown): PlayInput {
  const where = `inputs.${name}`;
  if (!NAME_PATTERN.test(name)) {
    throw new PlayError(`Input name "${name}" must start with a letter and use only letters, digits, "-" and "_".`);
  }
  if (value === "required") return { name };
  if (!isMapping(value)) throw new PlayError(`${where} must be "required" or { default: "<text>" }.`);
  closedKeys(value, INPUT_KEYS, where);
  if (typeof value.default !== "string") throw new PlayError(`${where}.default must be text; put it in quotes.`);
  return { name, default: value.default };
}

function splitFrontmatter(source: string): { frontmatter: string; body: string } {
  const normalized = source.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/u.exec(normalized);
  if (!match) throw new PlayError("A play starts with frontmatter between two --- lines, then the brief.");
  return { frontmatter: match[1]!, body: normalized.slice(match[0].length) };
}

function parseFrontmatter(frontmatter: string): Mapping {
  // Duplicate keys, a second document and bad syntax are errors here. A YAML
  // reader that keeps the last duplicate would drop a participant in silence.
  const document = parseDocument(frontmatter, { version: "1.2", merge: false, uniqueKeys: true });
  const problem = document.errors[0] ?? document.warnings[0];
  if (problem) throw new PlayError(`The frontmatter is not valid YAML: ${problem.message.split("\n")[0]}`);
  return mapping(document.toJS(), "The frontmatter");
}

export function parsePlay(bytes: Uint8Array): PlayDocument {
  if (bytes.byteLength > MAX_PLAY_BYTES) throw new PlayError(`A play can be at most ${MAX_PLAY_BYTES / 1024} KB.`);
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new PlayError("The play is not UTF-8 text.");
  }
  const { frontmatter, body } = splitFrontmatter(source);
  const raw = parseFrontmatter(frontmatter);
  closedKeys(raw, PLAY_KEYS, "the frontmatter");

  const name = text(raw.name, "name");
  if (!NAME_PATTERN.test(name)) {
    throw new PlayError(`name "${name}" must start with a letter and use only letters, digits, "-" and "_".`);
  }
  if (raw.version === undefined) throw new PlayError("version is missing. Write version: 1.");
  if (raw.participants === undefined) throw new PlayError("participants is missing.");
  const participants = Object.entries(mapping(raw.participants, "participants"))
    .map(([label, value]) => parseParticipant(label, value));
  if (participants.length < 2) throw new PlayError("A play needs at least two participants. For one, use scout ask.");
  const inputs = raw.inputs === undefined ? []
    : Object.entries(mapping(raw.inputs, "inputs")).map(([input, value]) => parseInput(input, value));
  if (!body.trim()) throw new PlayError("The play has no brief. Write it below the frontmatter.");

  const description = optionalText(raw.description, "description");
  const role = optionalText(raw.role, "role");
  if (role && !NAME_PATTERN.test(role)) {
    throw new PlayError(`role "${role}" must be a role name, such as reviewer. It is read from .agents/<role>/instructions.md.`);
  }
  const returns = optionalText(raw.returns, "returns");
  return {
    name,
    ...(description ? { description } : {}),
    version: only(raw.version, 1, "version"),
    mode: only(raw.mode, "panel", "mode"),
    ...(role ? { role } : {}),
    participants,
    require: only(raw.require, "all", "require"),
    synthesize: only(raw.synthesize, "none", "synthesize"),
    independent: only(raw.independent, true, "independent"),
    inputs,
    ...(returns ? { returns } : {}),
    body,
    sha256: sha256Hex(bytes),
    source,
  };
}
