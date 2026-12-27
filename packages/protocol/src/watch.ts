/**
 * Watcher setups: how often a watcher looks, what it looks at, and what it
 * compares that with. A setup is a template in crew.json; it runs only where
 * it is attached to a mission or a project.
 */

import { EXECUTION_MODES, isExecutionMode, type ExecutionMode } from "./agent-runs.js";
import type { ScoutId } from "./common.js";

export const WATCH_DEFAULT_SETUP = "watcher" as const;
export const WATCH_DEFAULT_SEAT = "watcher" as const;
export const WATCH_DEFAULT_EVERY = "1h" as const;

export const WATCH_LIMITS = {
  everyMinMs: 5 * 60_000,
  everyMaxMs: 30 * 24 * 60 * 60_000,
  pathsMax: 32,
  anchorsMax: 16,
  refMaxChars: 512,
  instructionsMaxChars: 8_000,
  pointsMax: 3,
  pointMaxChars: 280,
  citesPerPointMax: 8,
  cluesMax: 12,
  clueMaxChars: 280,
} as const;

export const WATCH_SESSIONS = ["fresh", "warm"] as const;
export type WatchSession = (typeof WATCH_SESSIONS)[number];

/** Inline direction, a file in the project, or an installed skill. */
export type WatchInstructions = string | { file: string } | { skill: string };

/** One named setup as written in crew.json. Every field is optional; defaults apply when it is resolved. */
export interface WatchSetup {
  /** Crew seat that does the looking. Default `watcher`. */
  seat?: string;
  /** Interval between looks: `30m`, `1h`, `1d`. Default `1h`. */
  every?: string;
  /** `fresh` starts a new session for each look (default); `warm` resumes the last one when it can. */
  session?: WatchSession;
  /** Default: `work` on a mission, `workload` on a project. */
  executionMode?: ExecutionMode;
  /** Project-relative directories or globs. Commits outside them never start a look. */
  paths?: string[];
  /** What the work is compared with: project files, or URLs and Studio refs. */
  anchors?: string[];
  instructions?: WatchInstructions;
  note?: string;
}

/** A setup attached to something: its name, and any field to change for this attachment. */
export interface WatchAttachment extends WatchSetup {
  setup: string;
}

/** What `WorkPlanSpec.watch` and a role assignment accept: a setup name, or a setup with changes. */
export type WatchRequest = string | (WatchSetup & { setup?: string });

/** A setup with every default applied. */
export interface ResolvedWatchSetup {
  setup: string;
  seat: string;
  every: string;
  everyMs: number;
  session: WatchSession;
  executionMode?: ExecutionMode;
  paths: string[];
  anchors: string[];
  instructions?: WatchInstructions;
  note?: string;
}

/** A resolved setup bound to a project and a runtime, as kept on the role assignment. */
export interface WatchBinding extends ResolvedWatchSetup {
  projectRoot: string;
  executionMode: ExecutionMode;
  /** RuntimeSpec the seat resolved to when the watcher was attached. */
  runtime: string;
}

/** What a watcher last did and what it still holds open. Served beside its slot. */
export interface WatchStatus {
  assignmentId: ScoutId;
  /** Null until the first look has recorded a baseline. */
  lastCheckedAt: number | null;
  nextCheckAt: number;
  lastPassAt: number | null;
  /** How the last look ended: nothing changed, or how its pass answered. */
  lastOutcome: "baseline" | "unchanged" | WatchOutcome | "failed" | null;
  quietChecks: number;
  openPoints: Array<{ key: string; kind: WatchPointKind; text: string; since: number }>;
  clues: string[];
  /** Why the watcher is not looking, when it is not. */
  held?: string;
}

const EVERY_PATTERN = /^(\d{1,5})\s*(m|h|d)$/i;
const EVERY_UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESERVED_NAMES = new Set(["__proto__", "prototype", "constructor"]);

export function parseWatchEvery(value: unknown): { ok: true; every: string; everyMs: number } | { ok: false; error: string } {
  const match = typeof value === "string" ? EVERY_PATTERN.exec(value.trim()) : null;
  if (!match) return { ok: false, error: `every must be an interval such as "30m", "1h" or "1d"` };
  const unit = match[2]!.toLowerCase() as keyof typeof EVERY_UNIT_MS;
  const everyMs = Number(match[1]) * EVERY_UNIT_MS[unit];
  if (everyMs < WATCH_LIMITS.everyMinMs || everyMs > WATCH_LIMITS.everyMaxMs) {
    return { ok: false, error: "every must be between 5m and 30d" };
  }
  return { ok: true, every: `${Number(match[1])}${unit}`, everyMs };
}

/** True for a ref that names something outside the file system: a URL or a Studio ref. */
export function isWatchRemoteRef(ref: string): boolean {
  return /^(https?|studio|show):/i.test(ref);
}

/** A project-relative path that stays inside the project and cannot be read as a flag or pathspec magic. */
function projectPathError(value: string, label: string): string | null {
  if (/^[/~]/.test(value) || /^[a-z]:[\\/]/i.test(value)) return `${label} "${value}" must be relative to the project`;
  if (/^[-:!]/.test(value)) return `${label} "${value}" must not start with "${value[0]}"`;
  if (value.split(/[\\/]/).includes("..")) return `${label} "${value}" must stay inside the project`;
  if (/[\0\r\n]/.test(value)) return `${label} must be one line`;
  return null;
}

function stringList(raw: unknown, label: string, max: number, errors: string[]): string[] | undefined {
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== "string" || !entry.trim())) {
    errors.push(`${label} must be a list of non-empty strings`);
    return undefined;
  }
  const values = [...new Set(raw.map((entry: string) => entry.trim()))];
  if (values.length > max) errors.push(`${label} holds at most ${max} entries`);
  if (values.some((entry) => entry.length > WATCH_LIMITS.refMaxChars)) errors.push(`${label} entries hold at most ${WATCH_LIMITS.refMaxChars} characters`);
  return values;
}

const SETUP_FIELDS = new Set([
  "seat", "role", "every", "session", "executionMode", "paths", "anchors", "read", "instructions", "note",
]);

/**
 * Read one setup. Any error refuses the whole setup: a misspelled `paths`
 * must not widen what a watcher spends tokens on.
 */
export function parseWatchSetup(raw: unknown): { ok: true; setup: WatchSetup } | { ok: false; errors: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: ["must be an object"] };
  const input = raw as Record<string, unknown>;
  const errors: string[] = [];
  const setup: WatchSetup = {};
  const unknown = Object.keys(input).filter((key) => !SETUP_FIELDS.has(key));
  if (unknown.length) errors.push(`unknown field ${unknown.map((key) => `"${key}"`).join(", ")}`);

  if (input.seat !== undefined && input.role !== undefined) errors.push("use seat or role, not both");
  const seat = input.seat ?? input.role;
  if (seat !== undefined) {
    const name = typeof seat === "string" ? seat.trim().toLowerCase() : "";
    if (!isWatchSetupName(name)) errors.push("seat must be a crew role name");
    else setup.seat = name;
  }
  if (input.every !== undefined) {
    const every = parseWatchEvery(input.every);
    if (every.ok) setup.every = every.every;
    else errors.push(every.error);
  }
  if (input.session !== undefined) {
    if ((WATCH_SESSIONS as readonly unknown[]).includes(input.session)) setup.session = input.session as WatchSession;
    else errors.push(`session must be ${WATCH_SESSIONS.join(" or ")}`);
  }
  if (input.executionMode !== undefined) {
    if (isExecutionMode(input.executionMode)) setup.executionMode = input.executionMode;
    else errors.push(`executionMode must be ${EXECUTION_MODES.join(" or ")}`);
  }
  if (input.paths !== undefined) {
    const paths = stringList(input.paths, "paths", WATCH_LIMITS.pathsMax, errors);
    for (const path of paths ?? []) {
      const error = projectPathError(path, "path");
      if (error) errors.push(error);
    }
    if (paths) setup.paths = paths.map((path) => path.replace(/^\.\//, "").replace(/\/+$/, "") || ".");
  }
  if (input.anchors !== undefined && input.read !== undefined) errors.push("use anchors or read, not both");
  const refs = input.anchors ?? input.read;
  if (refs !== undefined) {
    const anchors = stringList(refs, "anchors", WATCH_LIMITS.anchorsMax, errors);
    for (const anchor of anchors ?? []) {
      const error = isWatchRemoteRef(anchor) ? (/[\s\0]/.test(anchor) ? `anchor "${anchor}" must hold no spaces` : null) : projectPathError(anchor, "anchor");
      if (error) errors.push(error);
    }
    if (anchors) setup.anchors = anchors;
  }
  if (input.instructions !== undefined) {
    const instructions = parseInstructions(input.instructions, errors);
    if (instructions) setup.instructions = instructions;
  }
  if (input.note !== undefined) {
    if (typeof input.note !== "string") errors.push("note must be a string");
    else if (input.note.trim()) setup.note = input.note.trim();
  }
  return errors.length ? { ok: false, errors } : { ok: true, setup };
}

function parseInstructions(raw: unknown, errors: string[]): WatchInstructions | null {
  if (typeof raw === "string") {
    const text = raw.trim();
    if (text && text.length <= WATCH_LIMITS.instructionsMaxChars) return text;
    errors.push(`instructions must hold 1 to ${WATCH_LIMITS.instructionsMaxChars} characters`);
    return null;
  }
  const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
  const [kind, value] = entries.length === 1 ? entries[0]! : [];
  if ((kind === "file" || kind === "skill") && typeof value === "string" && value.trim()) {
    const error = kind === "file" ? projectPathError(value.trim(), "instructions file") : null;
    if (!error) return kind === "file" ? { file: value.trim() } : { skill: value.trim() };
    errors.push(error);
    return null;
  }
  errors.push(`instructions must be text, {"file": "<path>"} or {"skill": "<name>"}`);
  return null;
}

export function isWatchSetupName(name: string): boolean {
  return NAME_PATTERN.test(name) && !RESERVED_NAMES.has(name);
}

export function parseWatchAttachment(raw: unknown): { ok: true; attachment: WatchAttachment } | { ok: false; errors: string[] } {
  if (typeof raw === "string") return parseWatchAttachment({ setup: raw });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, errors: ["must be a setup name or an object"] };
  const { setup: rawName, ...fields } = raw as Record<string, unknown>;
  const name = rawName === undefined ? WATCH_DEFAULT_SETUP : typeof rawName === "string" ? rawName.trim().toLowerCase() : "";
  const parsed = parseWatchSetup(fields);
  const errors = [
    ...(isWatchSetupName(name) ? [] : ["setup must be a setup name"]),
    ...(parsed.ok ? [] : parsed.errors),
  ];
  return parsed.ok && !errors.length ? { ok: true, attachment: { setup: name, ...parsed.setup } } : { ok: false, errors };
}

/** Lay one setup over another. A list replaces the list below it. */
export function mergeWatchSetups(base: WatchSetup, over: WatchSetup): WatchSetup {
  return structuredClone({ ...base, ...over });
}

/**
 * Apply an attachment to the named setup. The setup `watcher` needs no entry
 * in crew.json; any other name must be defined there.
 */
export function resolveWatchSetup(
  attachment: WatchAttachment,
  setups: Readonly<Record<string, WatchSetup>>,
): { ok: true; watch: ResolvedWatchSetup } | { ok: false; error: string } {
  const { setup: name, ...changes } = attachment;
  const defined = Object.prototype.hasOwnProperty.call(setups, name) ? setups[name]! : null;
  if (!defined && name !== WATCH_DEFAULT_SETUP) {
    const known = [...new Set([WATCH_DEFAULT_SETUP, ...Object.keys(setups)])].sort();
    return { ok: false, error: `no watcher setup "${name}" in crew.json. Known setups: ${known.join(", ")}.` };
  }
  const merged = mergeWatchSetups(defined ?? {}, changes);
  const every = parseWatchEvery(merged.every ?? WATCH_DEFAULT_EVERY);
  if (!every.ok) return { ok: false, error: every.error };
  return {
    ok: true,
    watch: {
      setup: name,
      seat: merged.seat ?? WATCH_DEFAULT_SEAT,
      every: every.every,
      everyMs: every.everyMs,
      session: merged.session ?? "fresh",
      ...(merged.executionMode ? { executionMode: merged.executionMode } : {}),
      paths: merged.paths ?? [],
      anchors: merged.anchors ?? [],
      ...(merged.instructions ? { instructions: merged.instructions } : {}),
      ...(merged.note ? { note: merged.note } : {}),
    },
  };
}

/* ── The answer of one look ── */

/**
 * `bend`: landed work drifts from the goal; it goes to whoever owns the work.
 * `steer`: something a person typed conflicts with an anchor; only the operator hears it.
 * `note`: worth keeping on the slot; nobody is messaged.
 */
export type WatchPointKind = "bend" | "steer" | "note";
export type WatchOutcome = "quiet" | "note" | "finding";

export interface WatchPoint {
  /** Stable topic key, so the same point is told once per baseline. */
  key: string;
  kind: WatchPointKind;
  text: string;
  cites: string[];
  /** The card this is about, when it is about one. */
  workId?: ScoutId;
}

export interface WatchAnswer {
  outcome: WatchOutcome;
  points: WatchPoint[];
  /** Keys of open points this look found settled. */
  resolved: string[];
  clues: string[];
}

export function watchPointKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

/** Cut at a word, and show that it was cut. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

const strings = (raw: unknown): string[] => Array.isArray(raw)
  ? raw.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).map((entry) => entry.trim())
  : [];

/**
 * The JSON object a look ends with. The last object with a known `outcome`
 * wins. Null when there is none, so a look that only talked changes nothing.
 * Points past the limit, or without a key, text and cite, are dropped. A long
 * text is cut, because a finding must not vanish for its length.
 */
export function parseWatchAnswer(output: string | undefined | null): WatchAnswer | null {
  if (!output?.trim()) return null;
  const candidates = [output];
  const start = output.lastIndexOf("{\"outcome\"");
  if (start >= 0) candidates.push(output.slice(start, output.lastIndexOf("}") + 1));
  for (const match of output.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)) candidates.push(match[1]!);
  for (const text of candidates.reverse()) {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(text.trim()) as Record<string, unknown>;
    } catch {
      continue;
    }
    const outcome = value?.outcome;
    if (outcome !== "quiet" && outcome !== "note" && outcome !== "finding") continue;
    const points = outcome === "quiet" || !Array.isArray(value.points) ? [] : value.points.flatMap((raw): WatchPoint[] => {
      const point = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const key = typeof point.key === "string" ? watchPointKey(point.key) : "";
      const text = typeof point.text === "string" ? cut(point.text.replace(/\s+/g, " ").trim(), WATCH_LIMITS.pointMaxChars) : "";
      const cites = [...new Set(strings(point.cites))].slice(0, WATCH_LIMITS.citesPerPointMax);
      if (!key || !text || !cites.length) return [];
      const kind: WatchPointKind = point.kind === "bend" || point.kind === "steer" ? point.kind : "note";
      return [{ key, kind, text, cites, ...(typeof point.workId === "string" && point.workId.trim() ? { workId: point.workId.trim() } : {}) }];
    });
    return {
      outcome,
      points: points.slice(0, WATCH_LIMITS.pointsMax),
      resolved: strings(value.resolved).map(watchPointKey).filter(Boolean),
      clues: strings(value.clues).slice(0, WATCH_LIMITS.cluesMax).map((clue) => cut(clue, WATCH_LIMITS.clueMaxChars)),
    };
  }
  return null;
}
