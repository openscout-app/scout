import { join } from "node:path";

import type { AgentHarness, HubHookHarness } from "@openscout/protocol";

import type { RuntimeEnv } from "../portable-types.js";

/** Harnesses with native on-disk session locators. */
export const SESSION_LOCATOR_HARNESSES = {
  codex: "codex" as AgentHarness,
  claude: "claude" as AgentHarness,
  antigravity: "antigravity" as AgentHarness,
} as const;

const SESSION_LOCATOR_KNOWN_HARNESSES: ReadonlySet<string> = new Set<AgentHarness>([
  "codex",
  "claude",
  "pi",
  "grok",
  "grok-acp",
  "kimi",
  "cursor",
  "opencode",
  "antigravity",
  "devin",
]);

export function normalizeSessionLocatorHarness(
  value: string | null | undefined,
): AgentHarness | undefined {
  const trimmed = value?.trim().toLowerCase().replace(/_/gu, "-");
  if (!trimmed) return undefined;
  if (trimmed === "agy" || trimmed === "antigravity-acp" || trimmed === "google-antigravity") {
    return SESSION_LOCATOR_HARNESSES.antigravity;
  }
  if (SESSION_LOCATOR_KNOWN_HARNESSES.has(trimmed)) {
    return trimmed as AgentHarness;
  }
  return undefined;
}

export function defaultAntigravitySessionRoots(
  homeDir: string,
  configuredRoot?: string,
): string[] {
  const configured = configuredRoot?.trim();
  if (configured) return [configured];
  return [
    join(homeDir, ".gemini", "antigravity-cli"),
    join(homeDir, ".gemini", "antigravity"),
    join(homeDir, ".gemini", "antigravity-ide"),
  ];
}

export const CLAUDE_TRANSCRIPT_FORMAT = {
  eventSource: "claude",
} as const;

export const CODEX_TRANSCRIPT_FORMAT = {
  eventSource: "codex",
  promptHarness: "codex",
} as const;

export function usesCodexTranscriptFormat(harness: HubHookHarness): boolean {
  return harness === "codex";
}

export type IndexedSessionHarness = "codex" | "claude" | "kimi" | "antigravity";

export const INDEXED_SESSION_HARNESSES: readonly IndexedSessionHarness[] = [
  "codex",
  "claude",
  "kimi",
  "antigravity",
];

export function discoverIndexedSessionRoots(input: {
  homeDir: string;
  env: RuntimeEnv;
  claudeProjectRoots: ReadonlyArray<{ root: string }>;
}): Array<{ harness: IndexedSessionHarness; root: string }> {
  const kimiHome = input.env.KIMI_CODE_HOME?.trim() || join(input.homeDir, ".kimi-code");
  const antigravityConfigured = input.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT?.trim();
  const antigravityRoots = antigravityConfigured
    ? [join(antigravityConfigured, "brain")]
    : [
      join(input.homeDir, ".gemini", "antigravity-cli", "brain"),
      join(input.homeDir, ".gemini", "antigravity", "brain"),
    ];
  return [
    {
      harness: "codex",
      root: input.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT ?? join(input.homeDir, ".codex", "sessions"),
    },
    {
      harness: "codex",
      root: join(input.homeDir, ".openai-codex", "sessions"),
    },
    ...input.claudeProjectRoots.map(({ root }) => ({ harness: "claude" as const, root })),
    {
      harness: "kimi",
      root: input.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT ?? join(kimiHome, "sessions"),
    },
    ...antigravityRoots.map((root) => ({ harness: "antigravity" as const, root })),
  ];
}

export function isIndexedSessionTranscriptFile(
  harness: IndexedSessionHarness,
  entry: string,
): boolean {
  // Kimi stores many JSONL-adjacent artifacts; only wire.jsonl is the transcript spine.
  if (harness === "kimi") return entry === "wire.jsonl";
  // Antigravity stores both transcript.jsonl (compact) and transcript_full.jsonl; index the compact spine once.
  if (harness === "antigravity") return entry === "transcript.jsonl";
  return entry.endsWith(".jsonl");
}

export type IndexedSessionSidecarKind = "wire_state" | "brain_state" | "none";

export function indexedSessionSidecarKind(
  harness: IndexedSessionHarness,
): IndexedSessionSidecarKind {
  if (harness === "kimi") return "wire_state";
  if (harness === "antigravity") return "brain_state";
  return "none";
}

export function indexedSessionUsesClaudeProjectMirror(
  harness: IndexedSessionHarness,
): boolean {
  return harness === "claude";
}

export function dispatchIndexedSessionHarness<T>(
  harness: IndexedSessionHarness,
  handlers: {
    codex: () => T;
    claude: () => T;
    kimi: () => T;
    antigravity: () => T;
  },
): T {
  switch (harness) {
    case "codex":
      return handlers.codex();
    case "claude":
      return handlers.claude();
    case "kimi":
      return handlers.kimi();
    case "antigravity":
      return handlers.antigravity();
  }
}

/** Harnesses whose transcripts say who wrote a turn well enough to tell a person's words from a delivered ask. */
export const PERSON_TURN_HARNESSES = ["claude", "codex"] as const;
export type PersonTurnHarness = typeof PERSON_TURN_HARNESSES[number];

export function isPersonTurnHarness(harness: string): harness is PersonTurnHarness {
  return (PERSON_TURN_HARNESSES as readonly string[]).includes(harness);
}
