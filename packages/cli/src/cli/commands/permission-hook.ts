import { randomUUID } from "node:crypto";
import { scoutBrokerPaths } from "@openscout/protocol";
import {
  CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS,
  NATIVE_PERMISSION_BODY_LIMIT_BYTES,
  OPERATOR_DENIED_REASON,
  describeAntigravityToolCall,
  extractTraceContextFromEnv,
  formatAntigravityWaitingFor,
  injectTraceHeaders,
  isValidAntigravitySessionId,
  nativePermissionDisplay,
  permissionRefusalMessage,
  removeAntigravitySessionRecord,
  spoolPermissionRefusal,
  unwrapAntigravityToolArgs,
  writeAntigravitySessionRecord,
  type PermissionRefusal,
} from "@openscout/runtime";

import { resolveLocalBrokerSocketPathForBaseUrl, requireBrokerNetworkTransport } from "@openscout/runtime/broker-api";
import { resolveLocalAgentBrokerUrl as resolvePermissionHookBrokerUrl } from "../../lib/core/broker/url.ts";
export { resolvePermissionHookBrokerUrl };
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
 *   Printing nothing hands the call back to the session's dialog. A headless
 *   session has none and Claude Code would refuse the call with nobody told, so
 *   there the hook never prints nothing: it holds, or it denies and says why.
 * - `antigravity`: Antigravity's `PreToolUse` / `PostToolUse` / `Stop` hook.
 *   PreToolUse precedes the harness's permission decision. Defer to its
 *   rules and only surface explicit questions and feedback requests.
 */

/** Antigravity's hook runs on every tool call, so input past this size is not worth reading. */
const MAX_INPUT_BYTES = 256 * 1024;
/** One attempt to open a request. It bounds a runtime that accepts the call and never answers. */
const OPEN_TIMEOUT_MS = 3_000;
const QUESTION_NOTIFY_TIMEOUT_MS = 500;
const WAIT_MS = 8_000;
const WAIT_TIMEOUT_MS = WAIT_MS + 4_000;
/** The longest pause between attempts to reach a runtime that went away. */
const MAX_RETRY_DELAY_MS = 5_000;
/**
 * How long the hook keeps trying a runtime it cannot reach. A restart takes
 * seconds; a runtime gone this long is not coming back for this request. A
 * dialog is still there to answer. Without one no card exists either, so the
 * hook denies the call and says so instead of leaving the agent stuck.
 */
const MAX_UNREACHABLE_MS = 10 * 60_000;
/** Claude Code ends the hook at the timeout Scout installed. A headless hold answers a minute before that. */
const MAX_HOLD_MS = CLAUDE_PERMISSION_HOOK_TIMEOUT_SECONDS * 1_000 - 60_000;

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

/** Set to `none` by Scout on the headless sessions it launches. */
const PERMISSION_DIALOG_ENV = "OPENSCOUT_PERMISSION_DIALOG";

/**
 * True when nobody would see the dialog this hook could hand back to. Claude
 * Code names its own entrypoint in the hook's environment: `cli` is the terminal
 * UI, `sdk-cli` is `--print`. Scout's mark covers a launch through another
 * entrypoint. The terminal UI wins over the mark, which a `claude` started by
 * hand inside a Scout session inherits.
 */
export function sessionHasNoDialog(env: NodeJS.ProcessEnv): boolean {
  const entrypoint = env.CLAUDE_CODE_ENTRYPOINT?.trim();
  if (entrypoint === "cli") return false;
  return entrypoint === "sdk-cli" || env[PERMISSION_DIALOG_ENV]?.trim() === "none";
}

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

type Opened = { requestId?: string; skipped?: string; decision?: "allow" | "deny"; reason?: string; grant?: string; rule?: string };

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
  now?: () => number;
  maxWaitMs?: number;
  /** Pause between attempts to reach the runtime (tests shorten it). */
  sleep?: (ms: number) => Promise<void>;
  /** How long to keep trying a runtime that cannot be reached. */
  maxUnreachableMs?: number;
  /** The hook's environment, which tells whether the session has a dialog. */
  env?: NodeJS.ProcessEnv;
  /** Leaves a refusal the hook made itself where the runtime records it. */
  spool?: (refusal: PermissionRefusal) => Promise<void>;
  /** False once the session that asked is gone. */
  sessionAlive?: () => boolean;
  /** Sends the raw hook input to the runtime's lifecycle route. The CLI passes the real one; tests and other callers send nothing. */
  forwardLifecycle?: (point: string, raw: string) => Promise<void>;
  /** How long the hook waits for that send after answering. */
  lifecycleWaitMs?: number;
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
  // Claude Code runs its hook only when a call needs an answer, so a long call is read whole and shortened to send.
  const raw = await readBoundedStdin(target === "claude" ? Number.POSITIVE_INFINITY : MAX_INPUT_BYTES);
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

type ClaudeAsk = {
  harness: "claude"; sessionId: string; cwd: string; toolName: string; toolInput: unknown;
  requestKey?: string; transcriptPath?: string; suggestions?: unknown[];
};

function claudeDecision(decision: Record<string, unknown>): string {
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } })}\n`;
}

/** "Allow always" comes back with the rules to keep: Claude Code writes them as its own "don't ask again". */
function allowed(outcome: Outcome): Record<string, unknown> {
  return { behavior: "allow", ...(Array.isArray(outcome.updatedPermissions) && outcome.updatedPermissions.length ? { updatedPermissions: outcome.updatedPermissions } : {}) };
}

/** Resolves once the request is decided or ended; the decision, if any, is written to stdout. */
export async function handleClaudePermissionHook(raw: string, deps: PermissionHookDeps = {}): Promise<void> {
  const post = deps.post ?? postJson;
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  const noDialog = sessionHasNoDialog(deps.env ?? process.env);
  let input: HookInput;
  try { input = JSON.parse(raw) as HookInput; } catch { return noDialog ? refuseUnreadable({}, deps) : undefined; }
  if (input?.hook_event_name !== "PermissionRequest") return;
  if (typeof input.session_id !== "string" || typeof input.cwd !== "string" || typeof input.tool_name !== "string") {
    return noDialog ? refuseUnreadable(input, deps) : undefined;
  }

  const requestKey = claudeRequestKey(input as HookInput & { session_id: string });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const ask: ClaudeAsk = {
    harness: "claude", sessionId: input.session_id, cwd: input.cwd,
    toolName: input.tool_name, toolInput: input.tool_input ?? null,
    ...(requestKey ? { requestKey } : {}),
    ...(typeof input.transcript_path === "string" ? { transcriptPath: input.transcript_path } : {}),
    // The runtime keeps only the persistent allow rules among them, for "Allow always".
    ...(Array.isArray(input.permission_suggestions) ? { suggestions: input.permission_suggestions } : {}),
  };
  if (noDialog) return holdWithoutDialog(ask, deps);
  let opened: Opened;
  try {
    opened = await post<Opened>(scoutBrokerPaths.v1.permissionsNative, ask, OPEN_TIMEOUT_MS);
  } catch {
    return;
  }
  if (opened?.decision === "allow") {
    write(claudeDecision({ behavior: "allow" }));
    return;
  }
  if (opened?.decision === "deny") {
    write(claudeDecision({ behavior: "deny", message: ruleDeniedMessage(opened) }));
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
      write(claudeDecision(outcome.decision === "allow" ? allowed(outcome) : { behavior: "deny", message: OPERATOR_DENIED_REASON }));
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

/**
 * Holds a request from a session with no dialog. There is nothing to hand it
 * back to, so every way out writes a decision, and only the runtime's own
 * "allow" is an allow. Anything else is tried again; when that runs out the call
 * is denied with the reason, and the refusal is left for the runtime to report.
 */
async function holdWithoutDialog(ask: ClaudeAsk, deps: PermissionHookDeps): Promise<void> {
  const post = deps.post ?? postJson;
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const sessionAlive = deps.sessionAlive ?? claudeProcessAlive;
  const denied = (reason: string) => claudeDecision({ behavior: "deny", message: permissionRefusalMessage(ask.toolName, reason) });
  // One key for this hook: an open that timed out but arrived is found again, not opened twice.
  const request = fitRequest({ ...ask, dialog: "none", requestKey: ask.requestKey ?? `claude:hook-${randomUUID()}` });
  const startedAt = now();
  let requestId: string | null = null;
  let failed = 0;
  let stalledSince: number | null = null;
  // A session that is gone takes no answer; its request ends when the polls stop.
  while (sessionAlive()) {
    if (now() - startedAt >= MAX_HOLD_MS) {
      return refuse(ask, "Nobody answered this request in the time Claude Code lets it wait.", deps);
    }
    let problem: string;
    try {
      if (!requestId) {
        const opened: Opened = await post<Opened>(scoutBrokerPaths.v1.permissionsNative, request, OPEN_TIMEOUT_MS);
        if (opened?.decision === "allow") return write(claudeDecision({ behavior: "allow" }));
        if (opened?.decision === "deny") return write(denied(ruleDeniedMessage(opened)));
        if (typeof opened?.requestId === "string" && opened.requestId) {
          requestId = opened.requestId;
          continue;
        }
        problem = "Scout's runtime did not put this request in front of the operator, so nobody could decide it.";
      } else {
        const outcome: Outcome = await post<Outcome>(scoutBrokerPaths.v1.permissionsNativeWait, { requestId, waitMs: WAIT_MS }, WAIT_TIMEOUT_MS);
        if (outcome?.state === "decided") {
          return write(outcome.decision === "allow" ? claudeDecision(allowed(outcome)) : denied(outcome.reason ?? OPERATOR_DENIED_REASON));
        }
        if (outcome?.state === "open") {
          failed = 0;
          stalledSince = null;
          continue;
        }
        // Closed with no decision, or a restarted runtime that does not know it: ask again.
        requestId = null;
        problem = "Scout's runtime kept closing this request without a decision.";
      }
    } catch (error) {
      if (error instanceof RuntimeHttpError && error.permanent) {
        return refuse(ask, `Scout's runtime rejected this permission request (HTTP ${error.status}), so nobody could decide it.`, deps);
      }
      problem = "Scout's runtime could not be reached, so nobody could decide this call.";
    }
    stalledSince ??= now();
    if (now() - stalledSince >= (deps.maxUnreachableMs ?? MAX_UNREACHABLE_MS)) return refuse(ask, problem, deps);
    await sleep(Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** Math.min(failed++, 3)));
  }
}

/** Denies a call nobody could decide, and leaves the refusal where the runtime reports it to the operator. */
async function refuse(ask: ClaudeAsk, reason: string, deps: PermissionHookDeps): Promise<void> {
  const write = deps.write ?? ((text: string) => { process.stdout.write(text); });
  const display = nativePermissionDisplay(ask);
  try {
    await (deps.spool ?? spoolPermissionRefusal)({
      harness: ask.harness, sessionId: ask.sessionId, cwd: ask.cwd, tool: ask.toolName,
      command: display.command ?? display.target ?? null, refusedBy: "scout", reason, at: (deps.now ?? Date.now)(),
    });
  } catch (error) {
    process.stderr.write(`scout permission-hook: could not leave the refusal for the runtime: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  write(claudeDecision({ behavior: "deny", message: permissionRefusalMessage(ask.toolName, reason) }));
}

function refuseUnreadable(input: HookInput, deps: PermissionHookDeps): Promise<void> {
  const word = (value: unknown, fallback: string) => typeof value === "string" && value ? value : fallback;
  return refuse({
    harness: "claude", sessionId: word(input?.session_id, "unknown"), cwd: word(input?.cwd, process.cwd()),
    toolName: word(input?.tool_name, "The tool call"), toolInput: input?.tool_input ?? null,
  }, "Scout could not read this permission request, so nobody could decide it.", deps);
}

/** Claude Code names its own process to its hooks. Without that the hold runs until it is answered. */
function claudeProcessAlive(): boolean {
  const pid = Number(process.env.CLAUDE_PID);
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function clipStrings(value: unknown, max: number): unknown {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((entry) => clipStrings(entry, max));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).slice(0, 50).map(([key, entry]) => [key, clipStrings(entry, max)]));
  }
  return value;
}

/**
 * The runtime refuses a body past its limit, so a long call is sent shortened
 * and marked: the runtime then leaves it to the operator, whatever the policy
 * says, because no rule saw all of it.
 */
function fitRequest<T extends ClaudeAsk>(request: T): T & { truncated?: true } {
  const fits = (body: unknown) => Buffer.byteLength(JSON.stringify(body)) <= NATIVE_PERMISSION_BODY_LIMIT_BYTES;
  if (fits(request)) return request;
  const { suggestions: _suggestions, ...kept } = request;
  for (const max of [8_000, 1_000, 100]) {
    const shorter = { ...kept, toolInput: clipStrings(request.toolInput, max), truncated: true } as T & { truncated: true };
    if (fits(shorter)) return shorter;
  }
  return { ...kept, toolInput: null, truncated: true } as T & { truncated: true };
}

function isAntigravityArtifactFeedbackRequest(toolName: string, args: Record<string, unknown>): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (normalized !== "write_file" && normalized !== "edit_file" && normalized !== "read_file" && normalized !== "view_file") {
    return false;
  }
  const metadata = unwrapAntigravityToolArgs(args.ArtifactMetadata);
  return metadata.RequestFeedback === true || metadata.RequestFeedback === "true";
}

function isAntigravityQuestionTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return normalized === "ask_question" || normalized === "notify_user" || normalized === "plan_input";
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

function hookTransport(origin: string) {
  const socket = resolveLocalBrokerSocketPathForBaseUrl(origin);
  if (socket) return { unix: socket, redirect: "error" as const };
  if (process.env.OPENSCOUT_BROKER_SOCKET_ONLY === "1" || new URL(origin).protocol !== "https:") {
    throw new Error("No local Scout broker socket configured");
  }
  requireBrokerNetworkTransport(new URL(origin));
  return { redirect: "error" as const };
}

/** Posts the raw input as it came. The route answers 204, so the body is never parsed. */
async function forwardLifecycleRaw(point: string, raw: string): Promise<void> {
  try {
    const origin = resolvePermissionHookBrokerUrl();
    const url = new URL("/v1/lifecycle/raw", origin);
    url.searchParams.set("harness", "antigravity");
    url.searchParams.set("point", point);
    const headers: Record<string, string> = { "content-type": "application/json" };
    injectTraceHeaders(headers, extractTraceContextFromEnv());
    const response = await fetch(url, {
      ...hookTransport(origin),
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
  const now = (deps.now ?? Date.now)();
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
      const effectiveCwd = cwd ?? workspaces[0] ?? null;
      const transcriptPath = typeof input.transcriptPath === "string" && input.transcriptPath.trim()
        ? input.transcriptPath.trim()
        : null;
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

      // Even a sandbox override or an external path is only a tool call.
      // A real permission menu or ACP request is handled separately.
      await removeAntigravitySessionRecord(sessionId, { directory });
    }
  } catch {
    // Never block Antigravity when hook input or disk state fails.
  }
  write(antigravityReplyFor(event));
}

/** The runtime answered, and refused the request. */
export class RuntimeHttpError extends Error {
  constructor(readonly status: number) {
    super(`runtime returned HTTP ${status}`);
  }

  /** The same request would be refused again. */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && ![408, 425, 429].includes(this.status);
  }
}

async function postJson<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  injectTraceHeaders(headers, extractTraceContextFromEnv());
  const origin = resolvePermissionHookBrokerUrl();
  const response = await fetch(new URL(path, origin), {
    ...hookTransport(origin),
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new RuntimeHttpError(response.status);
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
