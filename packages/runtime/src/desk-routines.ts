import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DeskCalloutTone } from "@openscout/protocol";

export interface DeskRoutineSchedule {
  every?: string;
  cron?: string;
  quietHours?: string;
  timeout?: string;
}

export interface DeskRoutineRuntime {
  mode: "script" | "agent";
  harness?: string;
  model?: string;
}

export interface DeskRoutinePresentation {
  tone?: DeskCalloutTone;
  speak?: boolean;
}

export interface DeskRoutineManifest {
  id: string;
  name: string;
  version: number;
  enabled: boolean;
  schedule?: DeskRoutineSchedule;
  runtime: DeskRoutineRuntime;
  sources: string[];
  desk?: DeskRoutinePresentation;
  instructions: string;
}

export interface DiscoveredDeskRoutine {
  manifest: DeskRoutineManifest;
  directory: string;
  manifestPath: string;
  scriptPath?: string;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripInlineComment(value: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(value[i - 1]!))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function parseScalar(raw: string): string | number | boolean {
  const cleaned = unquote(stripInlineComment(raw));
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  if (/^-?\d+$/.test(cleaned)) return Number.parseInt(cleaned, 10);
  return cleaned;
}

/**
 * Parses an Eve-aligned `AGENT.md` routine manifest (YAML frontmatter + markdown instructions).
 */
export function parseDeskRoutineManifest(markdown: string, fallbackId: string): DeskRoutineManifest {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const frontmatter = match?.[1] ?? "";
  const instructions = (match?.[2] ?? markdown).trim();

  const scalars: Record<string, string | number | boolean> = {};
  const blocks: Record<string, Record<string, string | number | boolean>> = {};
  const lists: Record<string, string[]> = {};

  let currentSection: string | null = null;
  for (const rawLine of frontmatter.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, "  ");
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      const kv = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1]!;
      const rest = stripInlineComment(kv[2] ?? "");
      if (!rest) {
        currentSection = key;
      } else {
        scalars[key] = parseScalar(rest);
        currentSection = null;
      }
      continue;
    }

    if (!currentSection) continue;
    if (trimmed.startsWith("- ")) {
      const item = unquote(stripInlineComment(trimmed.slice(2)));
      if (item) {
        lists[currentSection] ??= [];
        lists[currentSection]!.push(item);
      }
      continue;
    }

    const nested = trimmed.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (nested) {
      blocks[currentSection] ??= {};
      blocks[currentSection]![nested[1]!] = parseScalar(nested[2] ?? "");
    }
  }

  const id = typeof scalars.id === "string" && scalars.id ? scalars.id : fallbackId;
  const name = typeof scalars.name === "string" && scalars.name ? scalars.name : id;
  const version = typeof scalars.version === "number" && scalars.version > 0 ? scalars.version : 1;
  const enabled = typeof scalars.enabled === "boolean" ? scalars.enabled : true;

  const scheduleBlock = blocks.schedule;
  const schedule: DeskRoutineSchedule | undefined = scheduleBlock
    ? {
        ...(typeof scheduleBlock.every === "string" ? { every: scheduleBlock.every } : {}),
        ...(typeof scheduleBlock.cron === "string" ? { cron: scheduleBlock.cron } : {}),
        ...(typeof scheduleBlock.quietHours === "string" ? { quietHours: scheduleBlock.quietHours } : {}),
        ...(typeof scheduleBlock.timeout === "string" ? { timeout: scheduleBlock.timeout } : {}),
      }
    : undefined;

  const runtimeBlock = blocks.runtime ?? {};
  const mode = runtimeBlock.mode === "agent" ? "agent" : "script";
  const runtime: DeskRoutineRuntime = {
    mode,
    ...(typeof runtimeBlock.harness === "string" ? { harness: runtimeBlock.harness } : {}),
    ...(typeof runtimeBlock.model === "string" ? { model: runtimeBlock.model } : {}),
  };

  const deskBlock = blocks.desk;
  const rawTone = deskBlock?.tone;
  const tone: DeskCalloutTone | undefined =
    rawTone === "warm" || rawTone === "atc" || rawTone === "info" || rawTone === "alert"
      ? rawTone
      : undefined;
  const desk: DeskRoutinePresentation | undefined = deskBlock
    ? {
        ...(tone ? { tone } : {}),
        ...(typeof deskBlock.speak === "boolean" ? { speak: deskBlock.speak } : {}),
      }
    : undefined;

  return {
    id,
    name,
    version,
    enabled,
    ...(schedule && Object.keys(schedule).length > 0 ? { schedule } : {}),
    runtime,
    sources: lists.sources ?? [],
    ...(desk && Object.keys(desk).length > 0 ? { desk } : {}),
    instructions,
  };
}

export function defaultDeskRoutinesDir(home: string = homedir()): string {
  return join(home, ".openscout", "desk", "routines");
}

/**
 * Discovers Eve-aligned routine folders (`<dir>/<id>/AGENT.md` + optional `run.ts`/`run.mjs`/`run.js`).
 */
export function discoverDeskRoutines(routinesDir: string = defaultDeskRoutinesDir()): DiscoveredDeskRoutine[] {
  if (!existsSync(routinesDir)) return [];
  const entries = readdirSync(routinesDir, { withFileTypes: true });
  const discovered: DiscoveredDeskRoutine[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const directory = join(routinesDir, entry.name);
    const manifestPath = join(directory, "AGENT.md");
    if (!existsSync(manifestPath)) continue;
    try {
      const markdown = readFileSync(manifestPath, "utf8");
      const manifest = parseDeskRoutineManifest(markdown, entry.name);
      const scriptCandidates = ["run.ts", "run.mjs", "run.js"].map((name) => join(directory, name));
      const scriptPath = scriptCandidates.find((candidate) => existsSync(candidate));
      discovered.push({
        manifest,
        directory,
        manifestPath,
        ...(scriptPath ? { scriptPath } : {}),
      });
    } catch {
      // Skip unreadable routine manifests rather than failing discovery for healthy siblings.
    }
  }
  return discovered.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
}
