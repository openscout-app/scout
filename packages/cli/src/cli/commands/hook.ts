import type { HubHookEnvelope, HubHookHarness } from "@openscout/protocol";
import { hasControlSignalMarker, isSubagentHookPayload } from "@openscout/runtime/harnesses";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/broker-process-manager";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import { deliverHookToLocalRunner } from "@openscout/runtime/session-hub";
import { request as httpRequest } from "node:http";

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

function inferHookControlEvent(payload: Record<string, unknown>): "post_tool_use" | "stop" | "interrupt" | null {
  const raw = String(payload.hook_event_name ?? payload.hookEventName ?? payload.event ?? payload.type ?? "").trim();
  if (raw === "PostToolUse" || raw === "post_tool_use") return "post_tool_use";
  if (raw === "Interrupt" || raw === "interrupt") return "interrupt";
  if (raw === "Stop" || raw === "stop" || raw === "agent-turn-complete") return "stop";
  return null;
}

async function claimBrokerHookControl(
  sessionId: string,
  body: Record<string, unknown>,
  brokerSocketPath?: string,
): Promise<string | null> {
  const socketPath = brokerSocketPath ?? resolveBrokerSocketPathForBaseUrl(resolveBrokerControlUrl());
  if (!socketPath) return null;
  const serialized = JSON.stringify(body);
  return await new Promise<string | null>((resolve) => {
    const req = httpRequest(
      {
        socketPath,
        path: `/v1/sessions/${encodeURIComponent(sessionId)}/control/hook-claim?format=hook`,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(serialized),
        },
        timeout: 1_500,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8").trim();
          resolve(text || null);
        });
      },
    );
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.end(serialized);
  });
}

export async function ingestRawHookPayload(
  raw: string,
  options: {
    sessionId?: string;
    harness?: HubHookHarness;
    socketPath?: string;
    brokerSocketPath?: string;
    signalsDir?: string;
    spoolDir?: string;
    supportDirectory?: string;
    now?: () => number;
  } = {},
): Promise<{ ok: boolean; delivered?: "socket" | "spool" | "dropped"; controlOutput?: string }> {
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

  // Synchronous universal session control fast-path:
  // - Skip subagent tool hooks so main-session controls never leak.
  // - For PostToolUse/Interrupt, check the <0.2ms pending signal marker before
  //   touching the broker socket.
  // - For Stop, notify the broker to drain queued follow-ups without ever
  //   emitting `decision: "block"`.
  let controlOutput: string | undefined;
  const controlEvent = inferHookControlEvent(payload);
  if (sessionId && controlEvent && !isSubagentHookPayload(payload)) {
    if (controlEvent === "stop") {
      await claimBrokerHookControl(sessionId, { event: "stop", harness }, options.brokerSocketPath).catch(() => null);
    } else if (hasControlSignalMarker(sessionId, options.signalsDir)) {
      const out = await claimBrokerHookControl(
        sessionId,
        {
          event: controlEvent,
          harness,
          ...(typeof payload.tool_name === "string" ? { toolName: payload.tool_name } : {}),
        },
        options.brokerSocketPath,
      ).catch(() => null);
      if (out) controlOutput = out;
    }
  }

  return {
    ok: result.delivered !== "dropped",
    delivered: result.delivered,
    ...(controlOutput ? { controlOutput } : {}),
  };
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
    const res = await ingestRawHookPayload(raw, {
      sessionId: options.sessionId,
      harness: options.harness,
    });
    if (res.controlOutput) {
      context.output.writeText(`${res.controlOutput}\n`);
    }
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
    const res = await ingestRawHookPayload(raw, {
      sessionId: options.sessionId,
      harness: options.harness,
    });
    if (res.controlOutput) {
      process.stdout.write(`${res.controlOutput}\n`);
    }
  } catch {
    // Never fail or block harness execution.
  }
}
