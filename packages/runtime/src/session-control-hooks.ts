import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/u;

export function resolveControlSignalsDir(supportDirectory?: string): string {
  const runtimeDirectory = supportDirectory
    ? join(supportDirectory, "runtime")
    : resolveOpenScoutSupportPaths().runtimeDirectory;
  return join(runtimeDirectory, "control-signals");
}

export function controlSignalMarkerPath(sessionId: string, signalsDir?: string): string | null {
  const trimmed = sessionId.trim();
  if (!trimmed || !SAFE_SESSION_ID.test(trimmed)) return null;
  return join(signalsDir ?? resolveControlSignalsDir(), `${trimmed}.pending`);
}

/**
 * Maintain a lightweight `<signalsDir>/<sessionId>.pending` marker file so
 * synchronous harness hooks (`openscout-lifecycle.sh`, `scout hook ingest`)
 * pay only a single `<0.2 ms` `stat` check when no steer/interrupt is waiting.
 */
export function syncControlSignalMarker(
  sessionId: string,
  hasPending: boolean,
  signalsDir?: string,
): void {
  const marker = controlSignalMarkerPath(sessionId, signalsDir);
  if (!marker) return;
  try {
    if (hasPending) {
      mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
      writeFileSync(marker, "1\n", { mode: 0o600 });
    } else if (existsSync(marker)) {
      rmSync(marker, { force: true });
    }
  } catch {
    // Best-effort acceleration marker; SQLite remains the source of truth.
  }
}

export function hasControlSignalMarker(sessionId: string, signalsDir?: string): boolean {
  const marker = controlSignalMarkerPath(sessionId, signalsDir);
  return marker !== null && existsSync(marker);
}

/**
 * Filter subagent tool hook invocations so main-session steers/interrupts
 * never leak into nested subagent turns.
 */
export function isSubagentHookPayload(payload: Record<string, unknown>): boolean {
  for (const key of [
    "agent_id",
    "agentId",
    "parent_tool_use_id",
    "parentToolUseId",
    "subagent_id",
    "subagentId",
  ]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

export type HookClaimResult = {
  action: "none" | "inject_context" | "stop_turn";
  operationId?: string;
  text?: string;
  stopReason?: string;
  drained?: boolean;
};

/**
 * Format a claimed session-control decision into the synchronous hook stdout
 * payload understood by both Claude Code and Codex (`PostToolUse` supports
 * both `additionalContext` and `{ continue: false, stopReason }`).
 * Never emits `Stop` `decision: "block"`.
 */
export function formatHookControlResponse(
  claim: HookClaimResult,
): Record<string, unknown> | null {
  if (claim.action === "stop_turn") {
    return {
      continue: false,
      stopReason: claim.stopReason || "Interrupted via Scout session control.",
    };
  }
  if (claim.action === "inject_context" && claim.text?.trim()) {
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: claim.text.trim(),
      },
    };
  }
  return null;
}

export interface CodexHookTrustEntry {
  event: string;
  groupIndex: number;
  hookIndex: number;
  type: string;
  commandOrTool: string;
  timeoutSeconds?: number;
  isScoutHook: boolean;
  trustedHashPresent: boolean;
  stateKey: string;
}

export interface CodexHooksTrustReport {
  hooksPath: string;
  configPath: string;
  hooksPresent: boolean;
  entries: CodexHookTrustEntry[];
  untrustedScoutHooks: CodexHookTrustEntry[];
  longTimeoutStopHooks: CodexHookTrustEntry[];
  warnings: string[];
}

/**
 * Convert a Codex `hooks.json` PascalCase event name (e.g. `PostToolUse`) to
 * the snake_case key Codex writes in `[hooks.state."<path>:<event>:<g>:<h>"]`.
 */
export function codexHookStateEventName(event: string): string {
  return event
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .toLowerCase();
}

/**
 * Audit `~/.codex/hooks.json` against `[hooks.state."..."] trusted_hash`
 * entries in `~/.codex/config.toml` so `scout doctor` catches untrusted or
 * shifted Codex hooks and long-running Stop hooks (such as multi-day timeouts).
 */
export function inspectCodexHooksTrust(
  codexHomeDir = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
): CodexHooksTrustReport {
  const hooksPath = join(codexHomeDir, "hooks.json");
  const configPath = join(codexHomeDir, "config.toml");
  const entries: CodexHookTrustEntry[] = [];
  const warnings: string[] = [];

  if (!existsSync(hooksPath)) {
    return {
      hooksPath,
      configPath,
      hooksPresent: false,
      entries,
      untrustedScoutHooks: [],
      longTimeoutStopHooks: [],
      warnings,
    };
  }

  let configText = "";
  try {
    configText = readFileSync(configPath, "utf8");
  } catch {
    configText = "";
  }

  // Parse `[hooks.state."<key>"]` sections containing `trusted_hash = "sha256:..."`
  const trustedKeys = new Set<string>();
  const sectionRe = /\[hooks\.state\."([^"]+)"\]([\s\S]*?)(?=\n\[|$)/gu;
  for (const match of configText.matchAll(sectionRe)) {
    const key = match[1]!;
    const body = match[2] ?? "";
    if (/^\s*trusted_hash\s*=\s*"sha256:[0-9a-f]+"/mu.test(body)) {
      trustedKeys.add(key);
    }
  }

  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw;
    }
  } catch (error) {
    warnings.push(`Could not parse ${hooksPath}: ${error instanceof Error ? error.message : String(error)}`);
    return {
      hooksPath,
      configPath,
      hooksPresent: true,
      entries,
      untrustedScoutHooks: [],
      longTimeoutStopHooks: [],
      warnings,
    };
  }

  const hooksObj = (parsed.hooks && typeof parsed.hooks === "object" && !Array.isArray(parsed.hooks))
    ? (parsed.hooks as Record<string, unknown>)
    : parsed;

  for (const [event, groups] of Object.entries(hooksObj)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, groupIndex) => {
      if (!group || typeof group !== "object" || Array.isArray(group)) return;
      const list = (group as { hooks?: unknown }).hooks;
      if (!Array.isArray(list)) return;
      list.forEach((hook, hookIndex) => {
        if (!hook || typeof hook !== "object" || Array.isArray(hook)) return;
        const record = hook as Record<string, unknown>;
        const type = typeof record.type === "string" ? record.type : "command";
        const commandOrTool = type === "mcp_tool"
          ? `${String(record.server ?? "")}:${String(record.tool ?? "")}`
          : String(record.command ?? "");
        const timeoutSeconds = typeof record.timeout === "number"
          ? record.timeout
          : typeof record.timeoutSec === "number"
            ? record.timeoutSec
            : undefined;
        const isScoutHook = /openscout|scout\s+hook|^scout:/iu.test(commandOrTool);
        const stateKey = `${hooksPath}:${codexHookStateEventName(event)}:${groupIndex}:${hookIndex}`;
        const trustedHashPresent = trustedKeys.has(stateKey)
          || trustedKeys.has(`${hooksPath}:${event.toLowerCase()}:${groupIndex}:${hookIndex}`)
          || trustedKeys.has(`${hooksPath}:${event}:${groupIndex}:${hookIndex}`);
        entries.push({
          event,
          groupIndex,
          hookIndex,
          type,
          commandOrTool,
          ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
          isScoutHook,
          trustedHashPresent,
          stateKey,
        });
      });
    });
  }

  const untrustedScoutHooks = entries.filter((entry) => entry.isScoutHook && !entry.trustedHashPresent);
  const longTimeoutStopHooks = entries.filter(
    (entry) => entry.event.toLowerCase() === "stop" && (entry.timeoutSeconds ?? 0) >= 3600,
  );
  if (untrustedScoutHooks.length > 0) {
    warnings.push(
      `${untrustedScoutHooks.length} Scout hook(s) in ${hooksPath} have no trusted_hash in ${configPath}; Codex may skip them until approved.`,
    );
  }
  if (longTimeoutStopHooks.length > 0) {
    warnings.push(
      `${longTimeoutStopHooks.length} Codex Stop hook(s) configure a >=1h timeout; Scout keeps Stop strictly non-blocking (drain-only).`,
    );
  }

  return {
    hooksPath,
    configPath,
    hooksPresent: true,
    entries,
    untrustedScoutHooks,
    longTimeoutStopHooks,
    warnings,
  };
}
