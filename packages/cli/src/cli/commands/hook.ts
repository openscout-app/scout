import type { HubHookEnvelope, HubHookHarness } from "@openscout/protocol";
import { deliverHookToLocalRunner } from "@openscout/runtime/session-hub";

import type { ScoutCommandContext } from "../context.ts";

const MAX_HOOK_STDIN_BYTES = 512 * 1024;

export interface HookIngestOptions {
  subcommand: "ingest";
  sessionId?: string;
  harness?: HubHookHarness;
  help: boolean;
}

export function renderHookCommandHelp(): string {
  return [
    "Usage:",
    "  scout hook ingest [--session <id>] [--harness claude|codex] < payload.json",
    "",
    "Fast non-blocking hook receiver for Claude Code and Codex CLI.",
    "Forwards hook JSON to the local Session Hub runner socket, or appends to",
    "the local session spool when the runner is not listening. Always exits 0",
    "during ingest so harness execution is never blocked.",
  ].join("\n");
}

export function parseHookCommandOptions(args: string[]): HookIngestOptions {
  const result: HookIngestOptions = { subcommand: "ingest", help: false };
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h" || arg === "help") {
      return { ...result, help: true };
    }
    const [flag, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, undefined];

    if (flag === "--session") {
      const value = inline ?? args[++i];
      if (value?.trim()) result.sessionId = value.trim();
      continue;
    }
    if (flag === "--harness") {
      const value = (inline ?? args[++i])?.trim().toLowerCase();
      if (value === "claude" || value === "claude-code") result.harness = "claude";
      else if (value === "codex") result.harness = "codex";
      continue;
    }
    if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  if (positional[0] && positional[0] !== "ingest") {
    return { ...result, help: true };
  }
  return result;
}

function inferHarness(payload: Record<string, unknown>, explicit?: HubHookHarness): HubHookHarness {
  if (explicit) return explicit;
  if (
    typeof payload["thread-id"] === "string"
    || typeof payload["turn-id"] === "string"
    || payload.type === "agent-turn-complete"
    || typeof payload.rollout_path === "string"
  ) {
    return "codex";
  }
  return "claude";
}

function inferSessionId(payload: Record<string, unknown>, explicit?: string): string | undefined {
  if (explicit?.trim()) return explicit.trim();
  for (const key of ["session_id", "sessionId", "thread-id", "thread_id", "threadId", "conversation_id"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

async function readBoundedStdin(maxBytes: number): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of process.stdin) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
      total += buf.byteLength;
      if (total > maxBytes) return null;
      chunks.push(buf);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function ingestRawHookPayload(
  raw: string,
  options: {
    sessionId?: string;
    harness?: HubHookHarness;
    socketPath?: string;
    spoolDir?: string;
    supportDirectory?: string;
    now?: () => number;
  } = {},
): Promise<{ ok: boolean; delivered?: "socket" | "spool" | "dropped" }> {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false };
  }

  const payload = parsed as Record<string, unknown>;
  const harness = inferHarness(payload, options.harness);
  const sessionId = inferSessionId(payload, options.sessionId);
  const envelope: HubHookEnvelope = {
    harness,
    ...(sessionId ? { sessionId } : {}),
    receivedAt: (options.now ?? Date.now)(),
    payload,
  };

  const result = await deliverHookToLocalRunner(envelope, {
    socketPath: options.socketPath,
    spoolDir: options.spoolDir,
    supportDirectory: options.supportDirectory,
  });
  return { ok: result.delivered !== "dropped", delivered: result.delivered };
}

export async function runHookCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const options = parseHookCommandOptions(args);
  if (options.help) {
    context.output.writeText(renderHookCommandHelp());
    return;
  }

  try {
    const raw = await readBoundedStdin(MAX_HOOK_STDIN_BYTES);
    if (!raw) return;
    await ingestRawHookPayload(raw, {
      sessionId: options.sessionId,
      harness: options.harness,
    });
  } catch {
    // Always exit 0 on hook ingest so Claude Code and Codex are never blocked.
  }
}

export async function runFastHookIngest(args: string[]): Promise<void> {
  const options = parseHookCommandOptions(args);
  if (options.help) {
    process.stdout.write(`${renderHookCommandHelp()}\n`);
    return;
  }
  try {
    const raw = await readBoundedStdin(MAX_HOOK_STDIN_BYTES);
    if (!raw) return;
    await ingestRawHookPayload(raw, {
      sessionId: options.sessionId,
      harness: options.harness,
    });
  } catch {
    // Never fail or block harness execution.
  }
}
