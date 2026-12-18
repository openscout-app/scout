import { homedir, hostname, networkInterfaces } from "node:os";
import { resolve } from "node:path";

import { scoutBrokerPaths } from "@openscout/protocol";
import {
  HOOK_ALLOW_CACHE_DEFAULT_TTL_SECONDS,
  defaultAntigravityPermissionSettingsPaths,
  describeAntigravityToolCall,
  extractTraceContextFromEnv,
  formatAntigravityWaitingFor,
  injectTraceHeaders,
  isAllowedByAntigravityPermissionRules,
  isRestrictedByAntigravityPermissionRules,
  isFastPathEligiblePolicy,
  isValidAntigravitySessionId,
  loadContinuationPolicy,
  readAntigravityPermissionRulesFromPaths,
  readHookAllowGeneration,
  recordHookAllowWindow,
  removeAntigravitySessionRecord,
  revokeHookAllowCache,
  unwrapAntigravityToolArgs,
  writeAntigravitySessionRecord,
  type AntigravityPermissionRules,
} from "@openscout/runtime";

import { resolveScoutBrokerControlUrl } from "@openscout/runtime/daemon";
import type { ScoutCommandContext } from "../context.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";

/**
 * `scout permission-hook <claude|antigravity>`:
 *
 * - `claude`: Claude Code's `PermissionRequest` hook. Opens a native permission
 *   request on this machine's runtime and holds it open, so the operator can
 *   answer it from Scout whenever they get to it, or in the terminal. The
 *   decision is pushed to the hook's held request the moment it is made. The
 *   hook keeps holding until a decision, the dialog leaving, or the timeout
 *   Scout installed with it: a runtime restart only makes it reconnect.
 * - `antigravity`: Antigravity's `PreToolUse` / `PostToolUse` / `Stop` hook.
 *   Never pre-empts Antigravity's permission requests (no Scout card or
 *   blocking wait loop, no pre-emptive denial). On `PreToolUse`, routine calls
 *   defer immediately unless Turbo is checking a command. Escalating calls
 *   check Scout's own policy and auto-apply `{"decision":"allow"}` only when
 *   explicitly approved, deferring everything else back to Antigravity while
 *   recording passive waiting state for Scout's session radar.
 */

const MAX_INPUT_BYTES = 256 * 1024;
const OPEN_TIMEOUT_MS = 3_000;
const QUESTION_NOTIFY_TIMEOUT_MS = 500;
const WAIT_MS = 8_000;
const WAIT_TIMEOUT_MS = WAIT_MS + 4_000;
/** The longest pause between attempts to reach a runtime that went away. */
const MAX_RETRY_DELAY_MS = 5_000;
/**
 * How long the hook keeps trying a runtime it cannot reach. A restart takes
 * seconds; a runtime gone this long is not coming back for this dialog, which
 * Claude Code still shows in the session.
 */
const MAX_UNREACHABLE_MS = 10 * 60_000;
const DENIED_MESSAGE = "The operator denied this from Scout.";

type HookInput = {
  hook_event_name?: unknown;
  session_id?: unknown;
  cwd?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_use_id?: unknown;
  transcript_path?: unknown;
  permission_suggestions?: unknown;
};

function claudeRequestKey(input: HookInput & { session_id: string }): string | undefined {
  // Only coalesce on a real harness call identity (`tool_use_id`). Hashing the
  // payload would make two distinct identical calls share one key and let an
  // earlier "Allow once" authorize a second call.
  if (typeof input.tool_use_id === "string" && input.tool_use_id.trim()) {
    return `claude:${input.session_id}:${input.tool_use_id.trim()}`;
  }
  return undefined;
}

/**
 * Antigravity requires a `decision` on every PreToolUse reply and treats a missing one as "deny".
 * "ask" hands the call back to Antigravity's own approval rules, so the hook only observes.
 * Other events expect an empty object.
 */
const ANTIGRAVITY_ALLOW = '{"decision":"allow"}\n';
const ANTIGRAVITY_DEFER = '{"decision":"ask"}\n';
const ANTIGRAVITY_EMPTY = "{}\n";

function antigravityReplyFor(event: string): string {
  return event === "PostToolUse" || event === "Stop" || event === "PreInvocation" || event === "PostInvocation" || event === "SessionStart"
    ? ANTIGRAVITY_EMPTY
    : ANTIGRAVITY_DEFER;
}

type AntigravityHookInput = {
  hookEventName?: unknown;
  conversationId?: unknown;
  cwd?: unknown;
  workspacePaths?: unknown;
  transcriptPath?: unknown;
  artifactDirectoryPath?: unknown;
  toolCall?: unknown;
};

/** The tool's output, where the post-tool hook carries one as text. */
function postToolOutput(input: AntigravityHookInput & Record<string, unknown>): string | null {
  const call = input.toolCall && typeof input.toolCall === "object" ? input.toolCall as Record<string, unknown> : {};
  for (const value of [input.toolResult, input.toolOutput, input.output, call.result, call.output]) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

type Opened = { requestId?: string; skipped?: string; allowCacheSeconds?: number; decision?: "allow" | "deny"; reason?: string; grant?: string; rule?: string };

/**
 * What the harness tells its agent when one of the operator's deny rules
 * refused the call. It names no rule: an agent that learns which pattern
 * matched learns how to step around it. The rule goes to the record.
 */
function ruleDeniedMessage(_opened: Opened): string {
  return "The operator's Scout permission rules deny this call.";
}
type Outcome = { state?: "open" | "decided" | "ended"; decision?: "allow" | "deny"; updatedPermissions?: unknown; reason?: string; unknown?: boolean };

export type PermissionHookDeps = {
  post?: <T>(path: string, body: unknown, timeoutMs: number) => Promise<T>;
  write?: (text: string) => void;
  recordsDirectory?: string;
  allowCacheDirectory?: string;
  now?: () => number;
  maxWaitMs?: number;
  /** Pause between attempts to reach the runtime (tests shorten it). */
  sleep?: (ms: number) => Promise<void>;
  /** How long to keep trying a runtime that cannot be reached. */
  maxUnreachableMs?: number;
  /** Sends the raw hook input to the runtime's lifecycle route. The CLI passes the real one; tests and other callers send nothing. */
  forwardLifecycle?: (point: string, raw: string) => Promise<void>;
  /** How long the hook waits for that send after answering. */
  lifecycleWaitMs?: number;
  /** Override Antigravity settings paths checked for harness-native allow/deny rules (used by tests). */
  antigravitySettingsPaths?: readonly string[];
  /** Override parsed Antigravity permission rules directly (used by tests). */
  antigravityPermissionRules?: AntigravityPermissionRules;
  turboEnabled?: boolean;
  /** Override local fast-path policy eligibility check for read-only allow-cache windows (used by tests). */
  isFastPathEligible?: () => boolean;
};

/** The longest an Antigravity hook stays open after its answer, for the lifecycle send. */
const LIFECYCLE_FORWARD_WAIT_MS = 300;

export const PERMISSION_HOOK_HELP = [
  "Usage: scout permission-hook <claude|antigravity> < hook.json",
  "",
  "Internal harness hook entrypoint bridging tool permission events to the local Scout runtime.",
].join("\n");

export async function runPermissionHookCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (hasHelpFlagBeforeSeparator(args)) {
    context.output.writeText(PERMISSION_HOOK_HELP);
    return;
  }
  const target = args[0];
  if ((target !== "claude" && target !== "antigravity") || process.stdin.isTTY) {
    process.stderr.write("usage: scout permission-hook <claude|antigravity> < hook.json\n");
    return;
  }
  const raw = await readBoundedStdin(MAX_INPUT_BYTES);
  if (raw === null) {
    if (target === "antigravity") process.stdout.write(ANTIGRAVITY_DEFER);
    return;
  }
  if (target === "antigravity") {
    await handleAntigravityPermissionHook(raw, { forwardLifecycle: forwardLifecycleRaw });
    return;
  }
  await handleClaudePermissionHook(raw);
}

/** Resolves once the request is decided or ended; the decision, if any, is written to stdout. */
export async function handleClaudePermissionHook(raw: string, deps: PermissionHookDeps = {}): Promise<void> {
  const post = deps.post ?? postJson;
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  let input: HookInput;
  try { input = JSON.parse(raw) as HookInput; } catch { return; }
  if (input?.hook_event_name !== "PermissionRequest") return;
  if (typeof input.session_id !== "string" || typeof input.cwd !== "string" || typeof input.tool_name !== "string") return;

  const requestKey = claudeRequestKey(input as HookInput & { session_id: string });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ask = {
    harness: "claude", sessionId: input.session_id, cwd: input.cwd,
    toolName: input.tool_name, toolInput: input.tool_input ?? null,
    ...(requestKey ? { requestKey } : {}),
    ...(typeof input.transcript_path === "string" ? { transcriptPath: input.transcript_path } : {}),
    // The runtime keeps only the persistent allow rules among them, for "Allow always".
    ...(Array.isArray(input.permission_suggestions) ? { suggestions: input.permission_suggestions } : {}),
  };
  let opened: Opened;
  try {
    opened = await post<Opened>(scoutBrokerPaths.v1.permissionsNative, ask, OPEN_TIMEOUT_MS);
  } catch {
    return;
  }
  if (opened?.decision === "allow") {
    write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })}\n`);
    return;
  }
  if (opened?.decision === "deny") {
    write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: ruleDeniedMessage(opened) } } })}\n`);
    return;
  }
  let requestId = opened?.requestId;
  if (typeof requestId !== "string" || !requestId) return;

  // Held until the operator decides, the dialog leaves, or Claude Code's hook timeout ends it.
  const now = deps.now ?? Date.now;
  let failed = 0;
  let unreachableSince: number | null = null;
  /** Waits before the next attempt; false once the runtime has been away too long. */
  const backOff = async (): Promise<boolean> => {
    unreachableSince ??= now();
    if (now() - unreachableSince >= (deps.maxUnreachableMs ?? MAX_UNREACHABLE_MS)) return false;
    await sleep(Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** Math.min(failed++, 3)));
    return true;
  };
  for (;;) {
    let outcome: Outcome;
    try {
      outcome = await post<Outcome>(scoutBrokerPaths.v1.permissionsNativeWait, { requestId, waitMs: WAIT_MS }, WAIT_TIMEOUT_MS);
      failed = 0;
      unreachableSince = null;
    } catch {
      // The runtime is away (restarting, or stopped). Keep the dialog's place and reach it again.
      if (await backOff()) continue;
      return;
    }
    if (outcome?.state === "decided") {
      // "Allow always" comes back with the rules to keep: Claude Code writes them as its own "don't ask again".
      const decision = outcome.decision === "allow"
        ? { behavior: "allow", ...(Array.isArray(outcome.updatedPermissions) && outcome.updatedPermissions.length ? { updatedPermissions: outcome.updatedPermissions } : {}) }
        : { behavior: "deny", message: DENIED_MESSAGE };
      write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } })}\n`);
      return;
    }
    if (outcome?.state === "open") continue;
    // A restarted runtime no longer knows the request. Open it again while the dialog still waits.
    if (outcome?.state === "ended" && outcome.unknown) {
      try {
        const again = await post<Opened>(scoutBrokerPaths.v1.permissionsNative, { ...ask, reopen: true }, OPEN_TIMEOUT_MS);
        if (typeof again?.requestId !== "string" || !again.requestId) return;
        requestId = again.requestId;
        continue;
      } catch {
        if (await backOff()) continue;
        return;
      }
    }
    return;
  }
}

function isWithinAllowedRoots(targetPath: string, roots: string[]): boolean {
  const expanded = targetPath.startsWith("~/") ? `${homedir()}${targetPath.slice(1)}` : targetPath;
  const resolved = resolve(expanded);
  for (const root of roots) {
    const cleanRoot = resolve(root);
    if (resolved === cleanRoot || resolved.startsWith(`${cleanRoot}/`)) return true;
  }
  return false;
}

function antigravityToolFilePath(args: Record<string, unknown>): string {
  for (const key of ["Path", "file_path", "TargetFile", "path"] as const) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function isAntigravityArtifactFeedbackRequest(toolName: string, args: Record<string, unknown>): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (normalized !== "write_file" && normalized !== "edit_file" && normalized !== "read_file" && normalized !== "view_file") {
    return false;
  }
  const metadata = unwrapAntigravityToolArgs(args.ArtifactMetadata);
  return metadata.RequestFeedback === true || metadata.RequestFeedback === "true";
}

// The runtime judges the session root. A command that selects another
// directory needs its own grant. Never normalize through a possible symlink.
function usesSessionDirectory(args: Record<string, unknown>, cwd: string | null): boolean {
  if (!cwd?.startsWith("/")) return false;
  const root = cwd.replace(/\/+$/, "");
  return ["Cwd", "cwd", "workdir", "WorkingDirectory", "workingDirectory", "working_directory"].every(key => {
    const value = args[key];
    return value === undefined || value === "." ||
      (typeof value === "string" && value.startsWith("/") && value.replace(/\/+$/, "") === root);
  });
}

function shouldRecordAntigravityWaiting(
  toolName: string,
  args: Record<string, unknown>,
  allowedRoots: string[],
  antigravityRules: AntigravityPermissionRules,
  cwd: string | null,
): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (normalized === "ask_question" || normalized === "notify_user" || normalized === "plan_input") {
    return true;
  }
  if (normalized === "run_command" || normalized === "shell_exec") {
    const bypass = args.BypassSandbox === true || args.BypassSandbox === "true";
    if (!bypass) return false;
    return !isAllowedByAntigravityPermissionRules(toolName, args, antigravityRules, { cwd });
  }
  if (normalized === "write_file" || normalized === "edit_file" || normalized === "read_file" || normalized === "view_file") {
    if (isAntigravityArtifactFeedbackRequest(toolName, args)) return true;
    // A read changes nothing, so it never raises a card. Antigravity's own policy still decides it.
    if (normalized === "read_file" || normalized === "view_file") return false;
    const rawPath = antigravityToolFilePath(args);
    if (rawPath && allowedRoots.length > 0 && !isWithinAllowedRoots(rawPath, allowedRoots)) {
      return !isAllowedByAntigravityPermissionRules(toolName, args, antigravityRules, { cwd });
    }
  }
  return false;
}

function isAntigravityQuestionTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return normalized === "ask_question" || normalized === "notify_user" || normalized === "plan_input";
}

function isAntigravityPolicyGatedTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return (
    normalized === "run_command"
    || normalized === "shell_exec"
    || normalized === "write_file"
    || normalized === "edit_file"
    || normalized === "read_file"
    || normalized === "view_file"
  );
}

/**
 * Antigravity's lifecycle spoke. Its hooks need a decision on PreToolUse and JSON on every
 * event, so Scout installs no silent lifecycle hook there: this entry, which already
 * answers, also passes the raw input on. The send starts first, the answer is written
 * without waiting for it, and the hook then waits at most `lifecycleWaitMs` before it exits.
 * A failed or slow send changes nothing the harness sees.
 */
export async function handleAntigravityPermissionHook(raw: string, deps: PermissionHookDeps = {}): Promise<void> {
  const forwarding = startLifecycleForward(raw, deps);
  try {
    await answerAntigravityHook(raw, deps);
  } finally {
    await forwarding;
  }
}

function startLifecycleForward(raw: string, deps: PermissionHookDeps): Promise<void> {
  try {
    const event = (JSON.parse(raw) as { hookEventName?: unknown })?.hookEventName;
    if (!deps.forwardLifecycle || typeof event !== "string" || !/^[A-Za-z]{1,64}$/.test(event)) return Promise.resolve();
    const send = deps.forwardLifecycle(event, raw).catch(() => undefined);
    const waitMs = deps.lifecycleWaitMs ?? LIFECYCLE_FORWARD_WAIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); });
    return Promise.race([send, cap]).then(() => { if (timer) clearTimeout(timer); }, () => undefined);
  } catch {
    return Promise.resolve();
  }
}

/** Posts the raw input as it came. The route answers 204, so the body is never parsed. */
async function forwardLifecycleRaw(point: string, raw: string): Promise<void> {
  try {
    const url = new URL("/v1/lifecycle/raw", resolvePermissionHookBrokerUrl());
    url.searchParams.set("harness", "antigravity");
    url.searchParams.set("point", point);
    const headers: Record<string, string> = { "content-type": "application/json" };
    injectTraceHeaders(headers, extractTraceContextFromEnv());
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: raw,
      signal: AbortSignal.timeout(1_000),
    });
    await response.body?.cancel().catch(() => undefined);
  } catch {
    // Reported by the runtime when it gets there; the hook never sees it.
  }
}

async function answerAntigravityHook(raw: string, deps: PermissionHookDeps): Promise<void> {
  const post = deps.post ?? postJson;
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  const nowFn = deps.now ?? Date.now;
  const now = nowFn();
  const directory = deps.recordsDirectory;
  let event = "";
  try {
    const input = JSON.parse(raw) as AntigravityHookInput & Record<string, unknown>;
    const sessionId = typeof input?.conversationId === "string" ? input.conversationId.trim() : "";
    event = typeof input?.hookEventName === "string" ? input.hookEventName.trim() : "";
    if (!isValidAntigravitySessionId(sessionId)) {
      write(antigravityReplyFor(event));
      return;
    }
    if (event === "PostToolUse" || event === "Stop") {
      const output = event === "PostToolUse" ? postToolOutput(input) : null;
      if (output) {
        // Scout reads tool output only for hijack text, which raises the session's suspicion; it never decides here.
        const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : "/";
        const toolName = input.toolCall && typeof input.toolCall === "object" ? (input.toolCall as { name?: unknown }).name : undefined;
        await post("/v1/permissions/native/output", {
          harness: "antigravity", sessionId, cwd, output: output.slice(0, 256 * 1024), ...(typeof toolName === "string" ? { toolName } : {}),
        }, 1_500).catch(() => undefined);
      }
      await removeAntigravitySessionRecord(sessionId, { directory });
      write(ANTIGRAVITY_EMPTY);
      return;
    }
    if (event === "PreToolUse") {
      const toolObj = input.toolCall && typeof input.toolCall === "object" && !Array.isArray(input.toolCall)
        ? input.toolCall as { id?: unknown; name?: unknown; args?: unknown }
        : null;
      const toolName = typeof toolObj?.name === "string" ? toolObj.name.trim() : "";
      const args = unwrapAntigravityToolArgs(toolObj?.args);
      const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : null;
      const workspaces = Array.isArray(input.workspacePaths)
        ? input.workspacePaths.filter((p): p is string => typeof p === "string" && Boolean(p.trim()))
        : [];
      const artifactDir = typeof input.artifactDirectoryPath === "string" && input.artifactDirectoryPath.trim()
        ? [input.artifactDirectoryPath.trim()]
        : [];
      const allowedRoots = [...workspaces, ...(cwd ? [cwd] : []), ...artifactDir, "/tmp", "/private/tmp"];
      const effectiveCwd = cwd ?? workspaces[0] ?? null;
      const transcriptPath = typeof input.transcriptPath === "string" && input.transcriptPath.trim()
        ? input.transcriptPath.trim()
        : null;
      const antigravityRules = deps.antigravityPermissionRules
        ?? readAntigravityPermissionRulesFromPaths(
          deps.antigravitySettingsPaths
            ?? defaultAntigravityPermissionSettingsPaths({ cwd: effectiveCwd, workspacePaths: workspaces }),
        );
      const needsEscalation = Boolean(toolName && shouldRecordAntigravityWaiting(toolName, args, allowedRoots, antigravityRules, effectiveCwd));

      const recordWaiting = async () => {
        if (!toolName) return;
        const described = describeAntigravityToolCall(toolName, args);
        const waitingFor = formatAntigravityWaitingFor({
          toolUseId: typeof toolObj?.id === "string" ? toolObj.id : "hook",
          tool: toolName,
          ...described,
          at: now,
          alsoPending: 0,
        });
        await writeAntigravitySessionRecord({
          sessionId,
          cwd,
          transcriptPath,
          status: "waiting",
          waitingFor,
          statusUpdatedAt: now,
          toolCall: {
            id: typeof toolObj?.id === "string" && toolObj.id.trim() ? toolObj.id.trim() : null,
            name: toolName,
            args,
          },
        }, { directory });
      };

      // Pure interactive question/prompt tools (ask_question, notify_user, plan_input)
      // are NOT permission-gated tools in Antigravity: replying {"decision":"ask"}
      // would tell Antigravity to insert a permission gate ahead of the question UI.
      // Record passive waiting state, send a best-effort question notification to Scout,
      // and return {"decision":"allow"} so Antigravity opens its native question UI directly.
      if (toolName && isAntigravityQuestionTool(toolName)) {
        await recordWaiting();
        if (effectiveCwd) {
          const requestKey = typeof toolObj?.id === "string" && toolObj.id.trim() ? toolObj.id.trim() : undefined;
          await post<Opened>(scoutBrokerPaths.v1.permissionsNative, {
            harness: "antigravity",
            sessionId,
            cwd: effectiveCwd,
            toolName,
            toolInput: args,
            ...(transcriptPath ? { transcriptPath } : {}),
            ...(requestKey ? { requestKey } : {}),
            escalate: true,
          }, QUESTION_NOTIFY_TIMEOUT_MS).catch(() => undefined);
        }
        write(ANTIGRAVITY_ALLOW);
        return;
      }

      // Artifact feedback writes stay observe-only (never auto-approved) while letting
      // Antigravity apply its own file-write rules.
      if (toolName && isAntigravityArtifactFeedbackRequest(toolName, args)) {
        await recordWaiting();
        write(ANTIGRAVITY_DEFER);
        return;
      }

      const allowCacheDir = deps.allowCacheDirectory;
      const trackAllowCache = allowCacheDir !== undefined || !deps.post;

      // Antigravity can prompt for an ordinary command even without a sandbox
      // override. Turbo consults the runtime, but this alone is no evidence of a wait.
      const commandTool = /^(run_command|shell_exec)$/i.test(toolName);
      const restricted = commandTool && (!usesSessionDirectory(args, effectiveCwd)
        || isRestrictedByAntigravityPermissionRules(toolName, args, antigravityRules, { cwd: effectiveCwd }));
      const command = args.CommandLine ?? args.command;
      const checkTurbo = commandTool && !needsEscalation && !restricted
        && (args.BypassSandbox === undefined || args.BypassSandbox === false || args.BypassSandbox === "false")
        && typeof command === "string" && command.trim().length > 0
        && (deps.turboEnabled ?? loadContinuationPolicy().defaultMode === "auto")
        && !isAllowedByAntigravityPermissionRules(toolName, args, antigravityRules, { cwd: effectiveCwd });
      if (!needsEscalation && !checkTurbo) {
        const normalizedTool = toolName.trim().toLowerCase();
        if (
          trackAllowCache
          && (normalizedTool === "read_file" || normalizedTool === "view_file")
        ) {
          const fastPathEligible = deps.isFastPathEligible
            ? deps.isFastPathEligible()
            : isFastPathEligiblePolicy(loadContinuationPolicy());
          if (fastPathEligible) {
            const generationBefore = readHookAllowGeneration(allowCacheDir);
            if (generationBefore !== null) {
              recordHookAllowWindow({
                cacheDir: allowCacheDir,
                generationBefore,
                ttlSeconds: HOOK_ALLOW_CACHE_DEFAULT_TTL_SECONDS,
                requestedAtSeconds: Math.floor(nowFn() / 1_000),
              });
            }
          }
        }
        await removeAntigravitySessionRecord(sessionId, { directory });
        write(ANTIGRAVITY_DEFER);
        return;
      }

      // For calls that would escalate in Antigravity, ask Scout only whether
      // Scout's own policy explicitly auto-approves them. Never pre-empt
      // Antigravity's permission prompt with a Scout card, wait loop, or denial.
      if (!restricted && toolName && effectiveCwd && isAntigravityPolicyGatedTool(toolName)) {
        const generationBefore = trackAllowCache ? readHookAllowGeneration(allowCacheDir) : null;
        const requestKey = typeof toolObj?.id === "string" && toolObj.id.trim() ? toolObj.id.trim() : undefined;
        let opened: Opened | null = null;
        try {
          opened = await post<Opened>(scoutBrokerPaths.v1.permissionsNative, {
            harness: "antigravity",
            sessionId,
            cwd: effectiveCwd,
            toolName,
            toolInput: args,
            ...(transcriptPath ? { transcriptPath } : {}),
            ...(requestKey ? { requestKey } : {}),
            escalate: true,
          }, OPEN_TIMEOUT_MS);
        } catch {
          opened = null;
        }

        if (opened?.decision === "allow") {
          if (generationBefore !== null) revokeHookAllowCache(allowCacheDir);
          await removeAntigravitySessionRecord(sessionId, { directory });
          write(`${JSON.stringify({ decision: "allow" })}\n`);
          return;
        }
      }

      if (needsEscalation) await recordWaiting();
      else await removeAntigravitySessionRecord(sessionId, { directory });
    }
  } catch {
    // Never block Antigravity when hook input or disk state fails.
  }
  write(antigravityReplyFor(event));
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function thisHostNames(): Set<string> {
  const names = new Set<string>();
  const name = hostname().toLowerCase();
  names.add(name);
  names.add(name.endsWith(".local") ? name.slice(0, -".local".length) : `${name}.local`);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) names.add(entry.address.toLowerCase());
  }
  return names;
}

/**
 * The broker a permission hook talks to. The hook always runs beside its
 * harness on this machine, so it uses the local control URL. A session can
 * inherit `OPENSCOUT_BROKER_URL` set to this machine's mesh address
 * (`https://<lan-ip>:43110`); that listener's certificate is self-signed, so a
 * plain fetch fails and the hook falls back to "ask". The mesh URL is kept
 * only when it names another host.
 */
export function resolvePermissionHookBrokerUrl(
  env: Record<string, string | undefined> = process.env,
  local: { controlUrl?: () => string; hostNames?: () => Set<string> } = {},
): string {
  const controlUrl = (local.controlUrl ?? resolveScoutBrokerControlUrl)();
  const explicit = env.OPENSCOUT_BROKER_URL?.trim();
  if (!explicit) return controlUrl;
  let url: URL;
  try { url = new URL(explicit); } catch { return controlUrl; }
  const host = url.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) return explicit;
  const sameHost = host === "0.0.0.0" || (local.hostNames ?? thisHostNames)().has(host.replace(/^\[|\]$/g, ""));
  if (!sameHost) return explicit;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  let control: URL | null = null;
  try { control = new URL(controlUrl); } catch { control = null; }
  // Same machine: the control URL when it is the same broker, else that broker's loopback address.
  if (control && control.port === port) return controlUrl;
  return `http://127.0.0.1:${port}`;
}

async function postJson<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  injectTraceHeaders(headers, extractTraceContextFromEnv());
  const response = await fetch(new URL(path, resolvePermissionHookBrokerUrl()), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`runtime returned HTTP ${response.status}`);
  return await response.json() as T;
}

/** Null when the input is larger than `maxBytes`: the hook then stays out of the way. */
async function readBoundedStdin(maxBytes: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
