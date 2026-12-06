import { readFileSync } from "node:fs";
import { basename } from "node:path";

import { redactSecrets } from "./redact.js";
import type { DiscoveredTrace, TraceDigest } from "./types.js";

const MAX_MESSAGE_CHARS = 4_000;
const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;
const COMMIT_LINE_RE = /\[([A-Za-z0-9_./-]+)\s+([0-9a-f]{7,12})\]\s+([^\n]+)/g;

type Turn = {
  role: "user" | "assistant";
  text: string;
};

function clip(text: string, max = MAX_MESSAGE_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}\n\n[... clipped ${trimmed.length - max} chars]`;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if ((rec.type === "text" || rec.type === "input_text" || rec.type === "output_text") && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n").trim();
}

function isInjectedBoilerplate(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("<environment_context>") || trimmed.startsWith("<permissions instructions>")) return true;
  if (trimmed.startsWith("# AGENTS.md instructions")) return true;
  return false;
}

function parseCodexLines(lines: readonly string[]): {
  cwd: string | null;
  startedAt: string | null;
  endedAt: string | null;
  turns: Turn[];
} {
  let cwd: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  const turns: Turn[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = typeof obj.timestamp === "string" ? obj.timestamp : null;
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }

    if (obj.type === "session_meta" && obj.payload && typeof obj.payload === "object") {
      const payload = obj.payload as Record<string, unknown>;
      if (!cwd && typeof payload.cwd === "string") cwd = payload.cwd;
      if (!startedAt && typeof payload.timestamp === "string") startedAt = payload.timestamp;
      continue;
    }

    if (obj.type === "response_item" && obj.payload && typeof obj.payload === "object") {
      const payload = obj.payload as Record<string, unknown>;
      if (payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
        const text = extractTextFromContent(payload.content);
        if (!isInjectedBoilerplate(text)) {
          turns.push({ role: payload.role, text });
        }
      }
      continue;
    }

    if (obj.type === "event_msg" && obj.payload && typeof obj.payload === "object") {
      const payload = obj.payload as Record<string, unknown>;
      if (payload.type === "user_message" && typeof payload.message === "string" && !isInjectedBoilerplate(payload.message)) {
        turns.push({ role: "user", text: payload.message });
      } else if (payload.type === "agent_message" && typeof payload.message === "string" && payload.message.trim()) {
        turns.push({ role: "assistant", text: payload.message });
      }
    }
  }

  return { cwd, startedAt, endedAt, turns };
}

function parseClaudeLines(lines: readonly string[]): {
  cwd: string | null;
  startedAt: string | null;
  endedAt: string | null;
  turns: Turn[];
} {
  let cwd: string | null = null;
  let startedAt: string | null = null;
  let endedAt: string | null = null;
  const turns: Turn[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.isSidechain === true) continue;
    const ts = typeof obj.timestamp === "string" ? obj.timestamp : null;
    if (ts) {
      if (!startedAt) startedAt = ts;
      endedAt = ts;
    }
    if (!cwd && typeof obj.cwd === "string") cwd = obj.cwd;

    if ((obj.type === "user" || obj.type === "assistant") && obj.message && typeof obj.message === "object") {
      const message = obj.message as Record<string, unknown>;
      const text = extractTextFromContent(message.content);
      if (!isInjectedBoilerplate(text)) {
        turns.push({ role: obj.type, text });
      }
    }
  }

  return { cwd, startedAt, endedAt, turns };
}

function collapseConsecutiveAssistantTurns(turns: readonly Turn[]): Turn[] {
  const collapsed: Turn[] = [];
  for (const turn of turns) {
    if (turn.role === "user") {
      const prev = collapsed[collapsed.length - 1];
      if (prev && prev.role === "user" && prev.text === turn.text) continue;
      collapsed.push(turn);
    } else {
      const prev = collapsed[collapsed.length - 1];
      if (prev && prev.role === "assistant") {
        collapsed[collapsed.length - 1] = turn;
      } else {
        collapsed.push(turn);
      }
    }
  }
  return collapsed;
}

function deriveTitle(turns: readonly Turn[], fallback: string): string {
  const firstUser = turns.find((t) => t.role === "user");
  if (!firstUser) return fallback;
  const firstLine = firstUser.text.trim().split(/\r?\n/, 1)[0] ?? fallback;
  return firstLine.length > 96 ? `${firstLine.slice(0, 93)}...` : firstLine;
}

/**
 * Deterministically digest a Codex or Claude JSONL session log into compact,
 * secret-redacted Markdown suitable for committing to a private Git forge.
 */
export function digestTraceContent(trace: DiscoveredTrace, rawContent: string): TraceDigest {
  const lines = rawContent.split(/\r?\n/);
  const parsed = trace.harness === "claude" ? parseClaudeLines(lines) : parseCodexLines(lines);
  const turns = collapseConsecutiveAssistantTurns(parsed.turns);

  const prs = [...new Set(rawContent.match(PR_URL_RE) ?? [])].sort();
  const commitsSet = new Set<string>();
  const searchableText = turns.map((t) => t.text).join("\n");
  let match: RegExpExecArray | null;
  COMMIT_LINE_RE.lastIndex = 0;
  while ((match = COMMIT_LINE_RE.exec(searchableText)) !== null) {
    commitsSet.add(`${match[2]} (${match[1]}) ${match[3]?.trim() ?? ""}`);
  }
  const commits = [...commitsSet];

  const fallbackTitle = basename(trace.sourcePath, ".jsonl");
  const rawTitle = deriveTitle(turns, fallbackTitle);

  const mdLines: string[] = [
    `# ${rawTitle}`,
    "",
    `- **Session ID:** \`${trace.id}\``,
    `- **Harness:** \`${trace.harness}\``,
    ...(parsed.cwd ? [`- **Working directory:** \`${parsed.cwd}\``] : []),
    ...(parsed.startedAt ? [`- **Started:** ${parsed.startedAt}`] : []),
    ...(parsed.endedAt ? [`- **Ended:** ${parsed.endedAt}`] : []),
    `- **Raw size:** ${trace.sizeBytes} bytes`,
    ...(prs.length > 0 ? [`- **PRs:** ${prs.join(", ")}`] : []),
    "",
  ];

  if (commits.length > 0) {
    mdLines.push("## Commits", "");
    for (const commit of commits) {
      mdLines.push(`- \`${commit}\``);
    }
    mdLines.push("");
  }

  mdLines.push("## Conversation", "");
  if (turns.length === 0) {
    mdLines.push("_No conversational turns extracted._", "");
  } else {
    for (const turn of turns) {
      mdLines.push(turn.role === "user" ? "### User" : "### Assistant", "");
      mdLines.push(clip(turn.text), "");
    }
  }

  const redacted = redactSecrets(mdLines.join("\n"));
  const redactedTitle = redactSecrets(rawTitle).text;

  return {
    id: trace.id,
    harness: trace.harness,
    title: redactedTitle,
    cwd: parsed.cwd,
    startedAt: parsed.startedAt,
    endedAt: parsed.endedAt,
    turnCount: turns.filter((t) => t.role === "user").length,
    sourceBytes: trace.sizeBytes,
    prs,
    commits,
    markdown: redacted.text,
    redactionsCount: redacted.redactionsCount,
  };
}

export function digestTraceFile(trace: DiscoveredTrace): TraceDigest {
  const raw = readFileSync(trace.sourcePath, "utf8");
  return digestTraceContent(trace, raw);
}
