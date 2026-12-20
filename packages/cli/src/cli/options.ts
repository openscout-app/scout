import { renderScoutCommand } from "./removed-verbs.ts";
import { parseTaskSubject, validateTaskAsk, type ObservedSessionWatchCondition, type ScoutTaskAsk } from "@openscout/protocol";
import { parseSetupCommandOptions as parseLifecycleSetupOptions } from "../../bin/lifecycle-preflight.mjs";
import { homedir } from "node:os";
import { resolve } from "node:path";

import {
  epochMs,
  type ScoutCompletionRequest,
  type ScoutCompletionRelation,
  normalizeAgentSelectorSegment,
  normalizeReservedRuntimeProfileId,
  normalizeRuntimeProfileReasoningEffort,
  normalizeScoutLaunchableHarness,
  parseScoutRuntimeSpec,
  parseScoutComposerRoute,
  parseScoutComposerRouteTarget,
  resolveRuntimeProfileFromTo,
  SCOUT_RESERVED_RUNTIME_PROFILE_IDS,
  isExecutionMode,
  validateSandboxProfileName,
  validateWorkloadSlug,
  type ExecutionMode,
  type SandboxRequest,
} from "@openscout/protocol";

import { ScoutCliError } from "./errors.ts";
import { unknownScoutFlagMessage } from "./registry.ts";
import { MAX_INLINE_ASK_TIMEOUT_SECONDS, nativeSessionUuid } from "../lib/core/broker/ask-types.ts";
import { isRemoteA2AUrl, parseRemoteA2AUrl } from "../lib/core/a2a/outbound.ts";

import { parseContextRootCommandOptions, parseContextRootPrefix, type ContextRootOptions } from "./context-root-option.ts";
export { parseContextRootCommandOptions };

type TargetableMessageOptions = ContextRootOptions & {
  agentName: string | null;
  targetLabel?: string;
  targetRef?: string;
  channel?: string;
  harness?: string;
  shouldSpeak: boolean;
  wake: boolean;
  message: string;
  messageFile?: string;
  aliasProject?: string;
  aliasHost?: string;
};

export type ScoutSendCommandOptions = TargetableMessageOptions & {
  /** Opt in to tracked work on the ask invocation lifecycle. */
  tracked: boolean;
  noNotifs: boolean;
  wait: boolean;
  timeoutSeconds?: number;
};

export type ScoutTellCommandOptions = TargetableMessageOptions;

export type ScoutSetupCommandOptions = {
  currentDirectory: string;
  sourceRoots: string[];
  defaultHarness: string | null;
  installMcp: boolean;
  dryRun?: boolean;
};

export type ScoutAskCommandOptions = ContextRootOptions & {
  task?: ScoutTaskAsk;
  targets?: string[];
  image?: string;
  /** `--decision <file>[#id]`: read into `task.decision` and its pictures when the ask is sent. */
  decisionFile?: string;
  /** `--callback <file>`: read into `task.callback` when the ask is sent. */
  callbackFile?: string;
  /** `--attach-diff[=<rev>]`: splice caller-side git diff into the ask body with SHA-256 seal. */
  attachDiff?: boolean | string;
  /** `--attach-file <path>`: splice caller-side repo-contained file(s) into the ask body with SHA-256 seal. */
  attachFiles?: string[];
  agentName: string | null;
  requestId?: string;
  completion?: ScoutCompletionRequest;
  relation?: ScoutCompletionRelation;
  targetLabel?: string;
  existingTargetHandle?: string;
  runtimeProfile?: string;
  runtimeLiteral?: string;
  role?: string;
  executionSource?: Partial<Record<"harness" | "model" | "reasoningEffort", "flag" | "literal">>;
  model?: string;
  reasoningEffort?: string;
  targetRef?: string;
  projectPath?: string;
  channel?: string;
  harness?: string;
  session?: "new";
  timeoutSeconds?: number;
  replyMode?: "inline" | "notify" | "none";
  placement?: "background" | "foreground" | "attached" | "sandboxed";
  executionMode?: ExecutionMode;
  workload?: string;
  sandbox?: SandboxRequest;
  labels?: string[];
  message: string;
  promptFile?: string;
  aliasProject?: string;
  aliasHost?: string;
  /** `--on <host>`: start the session on that mesh machine; --project is a path there. */
  onHost?: string;
  /** Explicit bearer token for outbound `https://...` A2A asks. */
  a2aToken?: string;
  /** Explicit WAG issuer URL for outbound `https://...` A2A asks. */
  a2aIssuer?: string;
  /** Disable transparent direct local harness CLI fallback when the local broker is unavailable. */
  noDirectFallback?: boolean;
};

export type ScoutImplicitAskCommandOptions = ScoutAskCommandOptions;

export type ScoutWatchCommandOptions = ContextRootOptions & {
  agentName: string | null;
  channel?: string;
  conversationId?: string;
  since?: number;
  limit?: number;
  once: boolean;
};

export type ScoutChannelCommandOptions = ContextRootOptions & {
  channel?: string;
  latest?: number;
  markRead: boolean;
};

export type ScoutInboxCommandOptions = ContextRootOptions & {
  agentName: string | null;
  latest: number;
  since?: number;
};

export type ScoutLatestCommandOptions = ContextRootOptions & {
  agentId?: string;
  actorId?: string;
  channel?: string;
  conversationId?: string;
  limit: number;
  messages: boolean;
};

export type ScoutCardCreateCommandOptions = ContextRootOptions & {
  projectPath: string;
  agentName?: string;
  displayName?: string;
  harness?: string;
  model?: string;
  provider?: string;
  reasoningEffort?: string;
  permissionProfile?: string;
  requesterId: string | null;
  noInput?: boolean;
  oneTimeUse?: boolean;
};

export type ScoutMonitorCommandOptions = ContextRootOptions & {
  channel?: string;
  limit: number;
  intervalMs: number;
};

export type ScoutDoctorCommandOptions = ContextRootOptions & {
  detail: boolean;
  json: boolean;
  fix: boolean;
  force: boolean;
  dryRun: boolean;
  yes: boolean;
  /** Read-only host inventory (`scout doctor --host`). */
  host: boolean;
  capabilities: boolean;
};

function missingFlagValue(flag: string): never {
  throw new ScoutCliError(`missing value for ${flag}`);
}

function unexpectedArgs(commandName: string, args: string[]): never {
  throw new ScoutCliError(`unexpected arguments for ${commandName}: ${args.join(" ")}`);
}

function parseFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const current = args[index] ?? "";
  if (current === flag) {
    const value = args[index + 1];
    if (!value) {
      missingFlagValue(flag);
    }
    return { value, nextIndex: index + 1 };
  }

  const prefix = `${flag}=`;
  if (current.startsWith(prefix)) {
    return { value: current.slice(prefix.length), nextIndex: index };
  }

  missingFlagValue(flag);
}

function parseSinceTimestamp(value: string): number {
  const trimmed = value.trim();
  const duration = trimmed.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
  if (duration) {
    const amount = Number.parseFloat(duration[1] ?? "");
    const unit = (duration[2] ?? "").toLowerCase();
    const unitMs = unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
    return Date.now() - amount * unitMs;
  }

  const parsedEpoch = epochMs(trimmed);
  if (parsedEpoch !== null) {
    return parsedEpoch;
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return parsedDate;
  }

  throw new ScoutCliError(`invalid since value: ${value}`);
}

function appendLabelValues(target: string[], value: string): void {
  for (const entry of value.split(",")) {
    const label = entry.trim();
    if (label && !target.includes(label)) {
      target.push(label);
    }
  }
}

function flagNameFor(current: string, flagNames: readonly string[]): string | null {
  return flagNames.find((flag) => current === flag || current.startsWith(`${flag}=`)) ?? null;
}

function resolveInputFilePath(
  currentDirectory: string,
  filePath: string,
): string {
  return resolve(currentDirectory, filePath);
}

function rejectMixedBodySources(kind: "message" | "question"): never {
  throw new ScoutCliError(
    kind === "message"
      ? "provide either an inline message or --message-file/--body-file, not both"
      : "provide either an inline question or --prompt-file/--body-file, not both",
  );
}

function parseAskSessionPreference(
  value: string,
): NonNullable<ScoutAskCommandOptions["session"]> {
  if (value === "new") {
    return value;
  }
  throw new ScoutCliError(`invalid session: ${value}`);
}

function mergeAskSessionPreference(
  current: ScoutAskCommandOptions["session"],
  next: NonNullable<ScoutAskCommandOptions["session"]>,
): NonNullable<ScoutAskCommandOptions["session"]> {
  if (current && current !== next) {
    throw new ScoutCliError("provide only one ask session preference");
  }
  return next;
}

function shouldInferCurrentProjectAskTarget(input: {
  targetLabel?: string | null;
  projectPath?: string;
  harness?: string;
  model?: string;
  reasoningEffort?: string;
  role?: string;
  session?: ScoutAskCommandOptions["session"];
}): boolean {
  return !input.targetLabel
    && !input.projectPath
    && Boolean(input.harness || input.model || input.reasoningEffort || input.role || input.session);
}

type NaturalLanguageAskTarget =
  | {
      kind: "existing_handle";
      handle: string;
      message: string;
    }
  | {
      kind: "runtime_profile";
      profile: string;
      reasoningEffort?: string;
      message: string;
    }
  | {
      kind: "runtime_spec";
      literal: string;
      harness: string;
      model?: string;
      reasoningEffort?: string;
      message: string;
    };

function parseNaturalLanguageAskTarget(
  input: string,
  options: { allowMissingMessage?: boolean } = {},
): NaturalLanguageAskTarget | null {
  const trimmed = input.trim();
  if (/^agent\b/i.test(trimmed)) {
    const match = trimmed.match(/^agent\s+(.+?)\s+to(?:\s+(.+))?$/i);
    if (!match) {
      throw new ScoutCliError(
        'existing-target asks use "agent <name> to <request>"',
      );
    }
    const handle = normalizeAgentSelectorSegment(match[1] ?? "");
    const message = (match[2] ?? "").trim();
    if (!handle || (!message && !options.allowMissingMessage)) {
      throw new ScoutCliError(
        'existing-target asks use "agent <name> to <request>"',
      );
    }
    return { kind: "existing_handle", handle, message };
  }

  const leadingToken = trimmed.match(/^(\S+)(?:\s+|$)([\s\S]*)$/u);
  const runtimeToken = leadingToken?.[1] ?? "";
  const runtimeCandidate = runtimeToken.includes("/")
    || (normalizeScoutLaunchableHarness(runtimeToken) && !normalizeReservedRuntimeProfileId(runtimeToken))
    ? parseScoutRuntimeSpec(runtimeToken)
    : null;
  if (runtimeCandidate?.ok) {
    const message = (leadingToken?.[2] ?? "").replace(/^to\b[\s,;:-]*/i, "").trim();
    if (!message && !options.allowMissingMessage) {
      throw new ScoutCliError(`runtime ${runtimeToken} requires a request`);
    }
    return {
      kind: "runtime_spec",
      literal: runtimeToken,
      ...runtimeCandidate.value,
      message,
    };
  }
  if (runtimeCandidate && !runtimeCandidate.ok) {
    throw new ScoutCliError(runtimeCandidate.error);
  }

  const firstToken = trimmed.match(/^([A-Za-z][A-Za-z0-9_-]*)(.*)$/s);
  const profile = firstToken
    ? normalizeReservedRuntimeProfileId(firstToken[1] ?? "")
    : null;
  if (!profile) {
    return null;
  }

  let remainder = (firstToken?.[2] ?? "").replace(/^[\s,;:-]+/, "");
  let reasoningEffort: string | undefined;
  const withEffort = remainder.match(/^with\s+(\S+)\s+effort\b[\s,;:-]*/i);
  if (withEffort) {
    const normalized = normalizeRuntimeProfileReasoningEffort(withEffort[1] ?? "");
    if (!normalized) {
      throw new ScoutCliError(`invalid runtime profile effort: ${withEffort[1]}`);
    }
    reasoningEffort = normalized;
    remainder = remainder.slice(withEffort[0].length);
  } else {
    const effortToken = remainder.match(/^(\S+)(?:\s+|$)/);
    const normalized = effortToken
      ? normalizeRuntimeProfileReasoningEffort(effortToken[1] ?? "")
      : null;
    if (normalized && effortToken) {
      reasoningEffort = normalized;
      remainder = remainder.slice(effortToken[0].length);
    }
  }

  const message = remainder.replace(/^to\b[\s,;:-]*/i, "").trim();
  if (!message && !options.allowMissingMessage) {
    throw new ScoutCliError(`runtime profile ${profile} requires a request`);
  }
  return {
    kind: "runtime_profile",
    profile,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    message,
  };
}

function parseRuntimeProfileFlag(value: string): string {
  const reserved = normalizeReservedRuntimeProfileId(value);
  if (reserved) return reserved;
  // A user profile (added with `scout execute profiles.add`). The runtime owns the
  // list and answers `unknown runtime profile` for a name it does not know.
  const profile = normalizeAgentSelectorSegment(value);
  if (!profile) {
    throw new ScoutCliError(
      `invalid runtime profile: ${value}; expected ${SCOUT_RESERVED_RUNTIME_PROFILE_IDS.join(", ")} or a user profile name`,
    );
  }
  return profile;
}

function parseRuntimeProfileEffortFlag(value: string): string {
  const effort = normalizeRuntimeProfileReasoningEffort(value);
  if (!effort) {
    throw new ScoutCliError(`invalid runtime profile effort: ${value}`);
  }
  return effort;
}

function parseRuntimeLiteralFlag(value: string) {
  const parsed = parseScoutRuntimeSpec(value);
  if (!parsed.ok) {
    throw new ScoutCliError(`runtime_spec_invalid: ${parsed.error}`);
  }
  return parsed.value;
}

function mergeRuntimeDimension(
  dimension: string,
  explicitValue: string | undefined,
  literalValue: string | undefined,
): string | undefined {
  if (explicitValue && literalValue && explicitValue.toLowerCase() !== literalValue.toLowerCase()) {
    throw new ScoutCliError(
      `runtime_conflict: conflicting runtime ${dimension}: explicit ${explicitValue} and literal ${literalValue}`,
    );
  }
  return explicitValue ?? literalValue;
}

function mergeRuntimeProfileReasoningEffort(
  flagEffort: string | undefined,
  naturalEffort: string | undefined,
): string | undefined {
  if (flagEffort && naturalEffort && flagEffort !== naturalEffort) {
    throw new ScoutCliError(
      `runtime_conflict: conflicting runtime profile efforts: --effort ${flagEffort} and natural-language effort ${naturalEffort}`,
    );
  }
  return naturalEffort ?? flagEffort;
}

function rejectUnsupportedRuntimeProfileEffort(
  profile: string,
  reasoningEffort: string | undefined,
): void {
  // These profiles expose no effort selector through their ACP transports.
  if (reasoningEffort && (profile === "kimi" || profile === "oc" || profile === "opencode")) {
    throw new ScoutCliError(
      `reasoning_effort_harness_mismatch: ${profile} runtime profile does not support reasoning effort through its ACP transport`,
    );
  }
}

const SCOUT_MENTION_PATTERN = /(^|[\s([{'"`])@([A-Za-z0-9][A-Za-z0-9._/:-]*(?:#[A-Za-z0-9][A-Za-z0-9._/:-]*)?(?:\?[A-Za-z0-9][A-Za-z0-9._/:-]*)?)(?=$|[\s)\]}",.!?:;'"`])/g;

type MentionMatch = {
  label: string;
  start: number;
  end: number;
};

function extractMentionTargets(input: string): MentionMatch[] {
  const matches: MentionMatch[] = [];

  for (const match of input.matchAll(SCOUT_MENTION_PATTERN)) {
    const fullMatch = match[0];
    const prefix = match[1] ?? "";
    const label = match[2] ?? "";
    const start = match.index ?? 0;
    matches.push({
      label,
      start: start + prefix.length,
      end: start + fullMatch.length,
    });
  }

  return matches;
}

function stripMention(input: string, mention: MentionMatch): string {
  const before = input.slice(0, mention.start);
  const after = input.slice(mention.end);
  return `${before}${after}`.replace(/\s+/g, " ").trim();
}

type ComposerRoutedBody = {
  targetLabel?: string;
  targetRef?: string;
  projectPath?: string;
  channel?: string;
  message: string;
};

function mergeComposerChannel(
  existing: string | undefined,
  next: string | undefined,
): string | undefined {
  if (!next) {
    return existing;
  }
  if (existing && existing !== next) {
    throw new ScoutCliError(`route channel ${next} conflicts with --channel ${existing}`);
  }
  return next;
}

function parseComposerRoutedBody(
  input: string,
  commandName: "ask" | "send",
  currentDirectory: string,
): ComposerRoutedBody | null {
  const parsed = parseScoutComposerRoute(input);
  if (!parsed.route) {
    const [diagnostic] = parsed.diagnostics;
    if (diagnostic) {
      throw new ScoutCliError(diagnostic.message);
    }
    return null;
  }

  const { target } = parsed.route;
  if (target.kind === "agent_label") {
    return {
      targetLabel: target.label,
      message: parsed.body,
    };
  }
  if (target.kind === "existing_handle" || target.kind === "runtime_profile") {
    throw new ScoutCliError(`${target.kind} is an internal ask route and cannot be used with >>`);
  }
  if (target.kind === "route_alias") {
    return {
      targetLabel: target.value ?? `alias:${target.alias}`,
      message: parsed.body,
    };
  }
  if (target.kind === "target_handle") {
    return {
      targetLabel: target.value ?? `target:${target.handle}`,
      message: parsed.body,
    };
  }
  if (target.kind === "binding_ref") {
    return {
      targetLabel: `ref:${target.ref}`,
      targetRef: target.ref,
      message: parsed.body,
    };
  }
  if (target.kind === "session_id") {
    if (commandName === "send") {
      throw new ScoutCliError("send route operator must target an agent label, target handle, ref, channel, or broadcast");
    }
    return {
      targetLabel: target.value ?? `session:${target.sessionId}`,
      message: parsed.body,
    };
  }
  if (target.kind === "project_path") {
    if (commandName === "send") {
      throw new ScoutCliError("send route operator must target an agent label, target handle, ref, channel, or broadcast");
    }
    return {
      projectPath: resolveInputFilePath(currentDirectory, target.projectPath),
      message: parsed.body,
    };
  }
  if (target.kind === "channel") {
    if (commandName === "ask") {
      throw new ScoutCliError("ask route operator must target an agent label, target handle, ref, or project path");
    }
    return {
      channel: target.channel,
      message: parsed.body,
    };
  }
  if (target.kind === "broadcast") {
    if (commandName === "ask") {
      throw new ScoutCliError("ask route operator must target an agent label, target handle, ref, or project path");
    }
    return {
      channel: "shared",
      message: parsed.body,
    };
  }

  throw new ScoutCliError(
    `${commandName} route operator does not support agent id targets yet; use an agent label, target handle, ref, or project path`,
  );
}

export function parseSetupCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutSetupCommandOptions {
  try { return parseLifecycleSetupOptions(args, defaultCurrentDirectory); }
  catch (error) { throw new ScoutCliError((error as Error).message); }
}

export function parseWhoCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ContextRootOptions & { machine?: string; all?: boolean; limit?: number } {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let machine: string | undefined;
  let all = false;
  let limit: number | undefined;
  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index]!;
    if (current === "--machine" || current.startsWith("--machine=")) {
      const flag = parseFlagValue(parsed.args, index, "--machine");
      if (!flag.value.trim() || flag.value.startsWith("--")) missingFlagValue("--machine");
      machine = flag.value.trim();
      index = flag.nextIndex;
    } else if (current === "--all") {
      all = true;
    } else if (current === "--limit" || current.startsWith("--limit=")) {
      const flag = parseFlagValue(parsed.args, index, "--limit");
      if (!flag.value.trim() || flag.value.startsWith("--")) missingFlagValue("--limit");
      const parsedLimit = Number(flag.value.trim());
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        throw new ScoutCliError("--limit must be a positive integer");
      }
      limit = parsedLimit;
      index = flag.nextIndex;
    } else {
      unexpectedArgs("who", args);
    }
  }
  return { ...parsed, machine, ...(all ? { all } : {}), ...(limit !== undefined ? { limit } : {}) };
}

export function parseDoctorCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutDoctorCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let detail = false;
  let json = false;
  let fix = false;
  let force = false;
  let dryRun = false;
  let yes = false;
  let host = false;
  let capabilities = false;

  for (const current of parsed.args) {
    if (current === "--detail") { detail = true; continue; }
    if (current === "--capabilities") { capabilities = true; continue; }
    if (current === "--host") { host = true; continue; }
    if (current === "--json") {
      json = true;
      continue;
    }
    if (current === "--dry-run") { dryRun = true; continue; }
    if (current === "--force") { force = true; continue; }
    if (current === "--fix") {
      fix = true;
      continue;
    }
    if (current === "--yes" || current === "-y") {
      yes = true;
      continue;
    }
    unexpectedArgs("doctor", args);
  }

  if (force && !fix) throw new ScoutCliError("--force requires --fix");
  if (dryRun && !fix) throw new ScoutCliError("--dry-run requires --fix");
  if (yes && !fix) {
    throw new ScoutCliError("--yes requires --fix");
  }
  if (capabilities && (host || fix || detail)) throw new ScoutCliError("--capabilities is a separate read-only check. Use --json or --context-root.");
  if (host && (fix || detail)) {
    throw new ScoutCliError(`--host is a read-only inventory; it does not take ${fix ? "--fix" : "--detail"}`);
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    detail,
    json,
    fix,
    force,
    dryRun,
    yes,
    host,
    capabilities,
  };
}

export function parseSendCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutSendCommandOptions {
  return parseTargetableMessageCommandOptions("send", args, defaultCurrentDirectory);
}

export function parseTellCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutTellCommandOptions {
  const {
    tracked: _tracked,
    noNotifs: _noNotifs,
    wait: _wait,
    timeoutSeconds: _timeout,
    ...options
  } = parseTargetableMessageCommandOptions("tell", args, defaultCurrentDirectory);
  return options;
}

const SEND_TRACKED_FLAGS = ["--tracked", "--no-notifs", "--wait", "--timeout"] as const;
const REPEATED_DESTINATION_ERROR =
  "provide exactly one destination: repeated --to/--ref flags are not merged (use --channel for a group thread)";

function parseTargetableMessageCommandOptions(
  commandName: "send" | "tell",
  args: string[],
  defaultCurrentDirectory: string,
): ScoutSendCommandOptions {
  const allowTrackedFlags = commandName === "send";
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let agentName: string | null = null;
  let targetLabel: string | undefined;
  let targetRef: string | undefined;
  let channel: string | undefined;
  let shouldSpeak = false;
  let wake = false;
  let tracked = false;
  let noNotifs = false;
  let wait = false;
  let timeoutSeconds: number | undefined;
  let harness: string | undefined;
  let messageFile: string | undefined;
  let aliasProject: string | undefined;
  let aliasHost: string | undefined;
  const messageParts: string[] = [];

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (
      !allowTrackedFlags
      && SEND_TRACKED_FLAGS.some((flag) => current === flag || current.startsWith(`${flag}=`))
    ) {
      throw new ScoutCliError(
        `${current.split("=")[0]} is for work: use \`scout ask\` (\`--notify\` to return right away); \`scout tell\` posts a message only and never creates work`,
      );
    }
    if (allowTrackedFlags && current === "--tracked") {
      tracked = true;
      continue;
    }
    if (allowTrackedFlags && current === "--no-notifs") {
      noNotifs = true;
      continue;
    }
    if (allowTrackedFlags && current === "--wait") {
      wait = true;
      continue;
    }
    if (allowTrackedFlags && (current === "--timeout" || current.startsWith("--timeout="))) {
      const value = parseFlagValue(parsed.args, index, "--timeout");
      const parsedTimeout = Number(value.value);
      if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
        throw new ScoutCliError("--timeout must be a positive number of seconds");
      }
      timeoutSeconds = parsedTimeout;
      index = value.nextIndex;
      continue;
    }
    if (current === "--as" || current.startsWith("--as=")) {
      const value = parseFlagValue(parsed.args, index, "--as");
      agentName = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--to" || current.startsWith("--to=")) {
      if (targetLabel !== undefined) {
        throw new ScoutCliError(REPEATED_DESTINATION_ERROR);
      }
      const value = parseFlagValue(parsed.args, index, "--to");
      targetLabel = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--ref" || current.startsWith("--ref=")) {
      if (targetLabel !== undefined) {
        throw new ScoutCliError(REPEATED_DESTINATION_ERROR);
      }
      const value = parseFlagValue(parsed.args, index, "--ref");
      targetRef = value.value.replace(/^ref:/, "");
      targetLabel = `ref:${targetRef}`;
      index = value.nextIndex;
      continue;
    }
    if (current === "--channel" || current.startsWith("--channel=")) {
      const value = parseFlagValue(parsed.args, index, "--channel");
      channel = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--harness" || current.startsWith("--harness=")) {
      const value = parseFlagValue(parsed.args, index, "--harness");
      harness = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--alias-project" || current.startsWith("--alias-project=")) {
      const value = parseFlagValue(parsed.args, index, "--alias-project");
      aliasProject = resolveInputFilePath(parsed.currentDirectory, value.value);
      index = value.nextIndex;
      continue;
    }
    if (current === "--alias-host" || current.startsWith("--alias-host=")) {
      const value = parseFlagValue(parsed.args, index, "--alias-host");
      aliasHost = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--speak") {
      shouldSpeak = true;
      continue;
    }
    if (current === "--wake") {
      if (!allowTrackedFlags) {
        throw new ScoutCliError(
          "--wake forces a dispatch turn; `scout tell` never wakes or launches a target. Use `scout ask` when the target should act",
        );
      }
      wake = true;
      continue;
    }
    const fileFlag = flagNameFor(current, ["--message-file", "--body-file"]);
    if (fileFlag) {
      if (messageFile) {
        throw new ScoutCliError("message file was provided more than once");
      }
      const value = parseFlagValue(parsed.args, index, fileFlag);
      messageFile = resolveInputFilePath(parsed.currentDirectory, value.value);
      index = value.nextIndex;
      continue;
    }
    messageParts.push(current);
  }

  let message = messageParts.join(" ").trim();
  if (!targetLabel && !targetRef) {
    const routed = parseComposerRoutedBody(message, "send", parsed.currentDirectory);
    if (routed) {
      targetLabel = routed.targetLabel;
      targetRef = routed.targetRef;
      channel = mergeComposerChannel(channel, routed.channel);
      message = routed.message;
    }
  }
  if (message && messageFile) {
    rejectMixedBodySources("message");
  }
  if (!message && !messageFile) {
    throw new ScoutCliError("no message provided");
  }
  if ((aliasProject || aliasHost) && parseScoutComposerRouteTarget(targetLabel ?? "")?.kind !== "route_alias") {
    throw new ScoutCliError("--alias-project/--alias-host require --to alias:<name>");
  }
  if (timeoutSeconds !== undefined && !wait) {
    throw new ScoutCliError("--timeout requires --wait");
  }
  if ((noNotifs || wait) && !tracked) {
    throw new ScoutCliError(
      `${noNotifs ? "--no-notifs" : "--wait"} applies to tracked sends; add --tracked (or use \`scout ask\`). A plain \`scout send\` is a message-only FYI.`,
    );
  }
  if (noNotifs && wait) {
    throw new ScoutCliError("--no-notifs and --wait are mutually exclusive: --wait returns the result inline");
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    agentName,
    targetLabel,
    targetRef,
    channel,
    shouldSpeak,
    wake,
    tracked,
    noNotifs,
    wait,
    timeoutSeconds,
    harness,
    message,
    messageFile,
    aliasProject,
    aliasHost,
  };
}

function parseAskFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
  if (args[index] === flag && (!args[index + 1]?.trim() || args[index + 1]!.startsWith("--"))) missingFlagValue(flag);
  return parseFlagValue(args, index, flag);
}

export function parseAskCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutAskCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let agentName: string | null = null;
  let requestId: string | undefined;
  let completion: ScoutCompletionRequest | undefined;
  let relation: ScoutCompletionRelation | undefined;
  let targetLabel: string | null = null;
  const targets: string[] = [];
  const task: ScoutTaskAsk = { version: 1 };
  let image: string | undefined;
  let existingTargetHandle: string | undefined;
  let runtimeProfile: string | undefined;
  let runtimeLiteral: string | undefined;
  let role: string | undefined;
  let runtimeLiteralModel: string | undefined;
  let runtimeLiteralHarness: string | undefined;
  let runtimeLiteralEffort: string | undefined;
  let model: string | undefined;
  let reasoningEffort: string | undefined;
  let explicitHarnessFlag = false;
  let explicitModelFlag = false;
  let explicitEffortFlag = false;
  let targetRef: string | undefined;
  let projectPath: string | undefined;
  let rawProjectPath: string | undefined;
  let onHost: string | undefined;
  let channel: string | undefined;
  let harness: string | undefined;
  let session: ScoutAskCommandOptions["session"];
  let timeoutSeconds: number | undefined;
  let replyMode: ScoutAskCommandOptions["replyMode"];
  let placement: ScoutAskCommandOptions["placement"];
  let executionMode: ExecutionMode | undefined;
  let workload: string | undefined;
  let sandbox: SandboxRequest | undefined;
  let promptFile: string | undefined;
  let callbackFile: string | undefined;
  let decisionFile: string | undefined;
  let attachDiff: boolean | string | undefined;
  const attachFiles: string[] = [];
  let aliasProject: string | undefined;
  let aliasHost: string | undefined;
  let a2aToken: string | undefined;
  let a2aIssuer: string | undefined;
  let noDirectFallback = false;
  const labels: string[] = [];
  const messageParts: string[] = [];
  const remoteFlags = new Set(["--to", "--as", "--request-id", "--prompt-file", "--body-file",
    "--reply-mode", "--no-wait", "--timeout", "--a2a-token", "--a2a-issuer"]);
  const incompatible = new Set<string>();
  let firstMessageIndex: number | undefined;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--") { messageParts.push(...parsed.args.slice(index + 1)); break; }
    if (current.startsWith("-")) {
      const flag = current.split("=", 1)[0]!;
      if (!remoteFlags.has(flag)) incompatible.add(flag);
      if (replyMode && (flag === "--reply-mode" || flag === "--no-wait")) incompatible.add("multiple reply modes");
      if (timeoutSeconds && flag === "--timeout") incompatible.add("multiple --timeout values");
    }
    const taskBoolean = ({ "--operator": "operator", "--fyi": "fyi", "--notify": "notify", "--cancel": "cancel", "--steer": "steer", "--permission": "permission" } as const)[current as "--operator"];
    if (taskBoolean) { task[taskBoolean] = true; continue; }
    const taskValue = ["--continue", "--default-action", "--window", "--option", "--because", "--skill", "--callback", "--image", "--decision", "--subject"].find(flag => current === flag || current.startsWith(`${flag}=`));
    if (taskValue) {
      const value = parseAskFlagValue(parsed.args, index, taskValue);
      if (!value.value.trim() || value.value.startsWith("--")) missingFlagValue(taskValue);
      if (taskValue === "--continue") { if (task.continue) throw new ScoutCliError("--continue may appear only once"); task.continue = value.value.trim().replace(/^ref:/, ""); }
      if (taskValue === "--default-action") task.defaultAction = value.value;
      if (taskValue === "--window") task.window = Number(value.value);
      if (taskValue === "--option") (task.options ??= []).push(value.value);
      if (taskValue === "--skill") {
        if (task.skill) throw new ScoutCliError("--skill may appear only once");
        task.skill = value.value;
      }
      if (taskValue === "--because") task.because = value.value;
      if (taskValue === "--subject") {
        if (task.subject) throw new ScoutCliError("--subject may appear only once");
        try { task.subject = parseTaskSubject(value.value); } catch (error) { throw new ScoutCliError((error as Error).message); }
      }
      if (taskValue === "--callback") {
        if (callbackFile) throw new ScoutCliError("--callback may appear only once");
        callbackFile = resolveInputFilePath(parsed.currentDirectory, value.value);
      }
      if (taskValue === "--image") image = resolveInputFilePath(parsed.currentDirectory, value.value);
      if (taskValue === "--decision") {
        if (decisionFile) throw new ScoutCliError("--decision may appear only once");
        const hash = value.value.lastIndexOf("#");
        decisionFile = hash > 0
          ? `${resolveInputFilePath(parsed.currentDirectory, value.value.slice(0, hash))}${value.value.slice(hash)}`
          : resolveInputFilePath(parsed.currentDirectory, value.value);
      }
      index = value.nextIndex; continue;
    }
    if (current === "--completion" || current.startsWith("--completion=")) {
      const value = parseAskFlagValue(parsed.args, index, "--completion");
      if (value.value !== "explicit") throw new ScoutCliError("--completion must be explicit");
      completion = { mode: "explicit" };
      index = value.nextIndex;
      continue;
    }
    if (current === "--join-to" || current.startsWith("--join-to=")
      || current === "--continue-for" || current.startsWith("--continue-for=")) {
      const flag = current.startsWith("--join-to") ? "--join-to" : "--continue-for";
      const value = parseAskFlagValue(parsed.args, index, flag);
      if (relation) throw new ScoutCliError("--join-to and --continue-for are mutually exclusive and may appear only once");
      if (!value.value.trim()) throw new ScoutCliError(`${flag} requires a parent flight id`);
      relation = { kind: flag === "--join-to" ? "joined" : "continuation", parentFlightId: value.value.trim() };
      index = value.nextIndex;
      continue;
    }
    if (current === "--request-id" || current.startsWith("--request-id=")) {
      const value = parseAskFlagValue(parsed.args, index, "--request-id");
      requestId = value.value.trim();
      if (!requestId || requestId.length > 256) throw new ScoutCliError("--request-id must contain 1 to 256 characters");
      index = value.nextIndex;
      continue;
    }
    if (current === "--as" || current.startsWith("--as=")) {
      const value = parseAskFlagValue(parsed.args, index, "--as");
      agentName = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--to" || current.startsWith("--to=")) {
      const value = parseAskFlagValue(parsed.args, index, "--to");
      if (!value.value.trim() || value.value.startsWith("--")) missingFlagValue("--to");
      const sessionId = nativeSessionUuid(value.value);
      const target = sessionId ? `session:${sessionId}` : value.value;
      targetLabel ??= target;
      targets.push(target);
      index = value.nextIndex;
      continue;
    }
    if (current === "--profile" || current.startsWith("--profile=")) {
      const value = parseAskFlagValue(parsed.args, index, "--profile");
      runtimeProfile = parseRuntimeProfileFlag(value.value);
      index = value.nextIndex;
      continue;
    }
    if (current === "--runtime" || current.startsWith("--runtime=")) {
      const value = parseAskFlagValue(parsed.args, index, "--runtime");
      const runtime = parseRuntimeLiteralFlag(value.value);
      runtimeLiteral = value.value;
      runtimeLiteralHarness = runtime.harness;
      runtimeLiteralModel = runtime.model;
      runtimeLiteralEffort = runtime.reasoningEffort;
      index = value.nextIndex;
      continue;
    }
    if (current === "--role" || current.startsWith("--role=")) {
      const value = parseAskFlagValue(parsed.args, index, "--role");
      role = value.value.trim();
      if (!role) missingFlagValue("--role");
      index = value.nextIndex;
      continue;
    }
    if (current === "--model" || current.startsWith("--model=")) {
      const value = parseAskFlagValue(parsed.args, index, "--model");
      model = value.value.trim();
      explicitModelFlag = true;
      if (!model) missingFlagValue("--model");
      index = value.nextIndex;
      continue;
    }
    const effortFlag = flagNameFor(current, ["--effort", "--reasoning-effort"]);
    if (effortFlag) {
      const value = parseAskFlagValue(parsed.args, index, effortFlag);
      reasoningEffort = parseRuntimeProfileEffortFlag(value.value);
      explicitEffortFlag = true;
      index = value.nextIndex;
      continue;
    }
    if (current === "--ref" || current.startsWith("--ref=")) {
      const value = parseAskFlagValue(parsed.args, index, "--ref");
      if (targetRef) throw new ScoutCliError("--ref may appear only once");
      targetRef = value.value.replace(/^ref:/, "");
      task.ref = targetRef;
      index = value.nextIndex;
      continue;
    }
    if (current === "--project" || current.startsWith("--project=")) {
      const value = parseAskFlagValue(parsed.args, index, "--project");
      rawProjectPath = value.value;
      projectPath = resolveInputFilePath(parsed.currentDirectory, value.value);
      index = value.nextIndex;
      continue;
    }
    if (current === "--on" || current.startsWith("--on=") || current === "--host" || current.startsWith("--host=")) {
      const flag = current.startsWith("--host") ? "--host" : "--on";
      const value = parseAskFlagValue(parsed.args, index, flag);
      if (!value.value.trim() || value.value.startsWith("--")) missingFlagValue(flag);
      onHost = value.value.trim();
      index = value.nextIndex;
      continue;
    }
    if (current === "--channel" || current.startsWith("--channel=")) {
      const value = parseAskFlagValue(parsed.args, index, "--channel");
      channel = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--harness" || current.startsWith("--harness=")) {
      const value = parseAskFlagValue(parsed.args, index, "--harness");
      harness = normalizeScoutLaunchableHarness(value.value) ?? value.value;
      explicitHarnessFlag = true;
      index = value.nextIndex;
      continue;
    }
    if (current === "--alias-project" || current.startsWith("--alias-project=")) {
      const value = parseAskFlagValue(parsed.args, index, "--alias-project");
      aliasProject = resolveInputFilePath(parsed.currentDirectory, value.value);
      index = value.nextIndex;
      continue;
    }
    if (current === "--alias-host" || current.startsWith("--alias-host=")) {
      const value = parseAskFlagValue(parsed.args, index, "--alias-host");
      aliasHost = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--session" || current.startsWith("--session=")) {
      const value = parseAskFlagValue(parsed.args, index, "--session");
      session = mergeAskSessionPreference(
        session,
        parseAskSessionPreference(value.value),
      );
      index = value.nextIndex;
      continue;
    }
    if (current === "--new") {
      session = mergeAskSessionPreference(session, "new");
      continue;
    }
    if (current === "--timeout" || current.startsWith("--timeout=")) {
      const value = parseAskFlagValue(parsed.args, index, "--timeout");
      const parsedTimeout = Number(value.value);
      if (!Number.isInteger(parsedTimeout) || parsedTimeout <= 0 || parsedTimeout > MAX_INLINE_ASK_TIMEOUT_SECONDS) {
        throw new ScoutCliError(`invalid timeout: ${value.value} (must be between 1 and ${MAX_INLINE_ASK_TIMEOUT_SECONDS} seconds)`);
      }
      timeoutSeconds = parsedTimeout;
      index = value.nextIndex;
      continue;
    }
    if (current === "--reply-mode" || current.startsWith("--reply-mode=")) {
      const value = parseAskFlagValue(parsed.args, index, "--reply-mode");
      if (value.value !== "inline" && value.value !== "notify" && value.value !== "none") {
        throw new ScoutCliError(`invalid reply mode: ${value.value}`);
      }
      replyMode = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--no-wait") {
      replyMode = "none";
      continue;
    }
    if (current === "--sandbox" || current.startsWith("--sandbox=")) {
      const value = parseAskFlagValue(parsed.args, index, "--sandbox");
      const trimmed = value.value.trim();
      if (trimmed !== "none" && !validateSandboxProfileName(trimmed)) {
        throw new ScoutCliError(`invalid sandbox profile: ${value.value}`);
      }
      if (sandbox && sandbox.profile !== trimmed) {
        throw new ScoutCliError(`conflicting sandbox profile: ${sandbox.profile} and ${trimmed}`);
      }
      sandbox = { profile: trimmed };
      index = value.nextIndex;
      continue;
    }
    if (current === "--execution-mode" || current.startsWith("--execution-mode=")) {
      const value = parseAskFlagValue(parsed.args, index, "--execution-mode");
      const trimmed = value.value.trim();
      if (!isExecutionMode(trimmed)) {
        throw new ScoutCliError(`invalid execution mode: ${value.value} (expected work or workload)`);
      }
      if (executionMode && executionMode !== trimmed) {
        throw new ScoutCliError(`conflicting execution mode: ${executionMode} and ${trimmed}`);
      }
      executionMode = trimmed;
      index = value.nextIndex;
      continue;
    }
    if (current === "--workload" || current.startsWith("--workload=")) {
      const value = parseAskFlagValue(parsed.args, index, "--workload");
      const trimmed = value.value.trim();
      if (!validateWorkloadSlug(trimmed)) {
        throw new ScoutCliError(`invalid workload slug: ${value.value}`);
      }
      if (workload && workload !== trimmed) {
        throw new ScoutCliError(`conflicting workload slug: ${workload} and ${trimmed}`);
      }
      workload = trimmed;
      index = value.nextIndex;
      continue;
    }
    if (current === "--placement" || current.startsWith("--placement=")) {
      const value = parseAskFlagValue(parsed.args, index, "--placement");
      if (
        value.value !== "background"
        && value.value !== "foreground"
        && value.value !== "attached"
        && value.value !== "sandboxed"
      ) {
        throw new ScoutCliError(`invalid placement: ${value.value}`);
      }
      if (placement && placement !== value.value) {
        throw new ScoutCliError(`conflicting placement: ${placement} and ${value.value}`);
      }
      placement = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--foreground" || current === "--background") {
      const requested = current === "--foreground" ? "foreground" : "background";
      if (placement && placement !== requested) {
        throw new ScoutCliError(`conflicting placement: ${placement} and ${requested}`);
      }
      placement = requested;
      continue;
    }
    const labelFlag = flagNameFor(current, ["--label", "--labels"]);
    if (labelFlag) {
      const value = parseAskFlagValue(parsed.args, index, labelFlag);
      appendLabelValues(labels, value.value);
      index = value.nextIndex;
      continue;
    }
    const fileFlag = flagNameFor(current, ["--prompt-file", "--body-file"]);
    if (fileFlag) {
      if (promptFile) {
        throw new ScoutCliError("prompt file was provided more than once");
      }
      const value = parseAskFlagValue(parsed.args, index, fileFlag);
      promptFile = resolveInputFilePath(parsed.currentDirectory, value.value);
      index = value.nextIndex;
      continue;
    }
    if (current === "--attach-diff") {
      if (attachDiff !== undefined) throw new ScoutCliError("--attach-diff may appear only once");
      attachDiff = true;
      continue;
    }
    if (current === "--no-direct-fallback") {
      noDirectFallback = true;
      continue;
    }
    if (current.startsWith("--attach-diff=")) {
      if (attachDiff !== undefined) throw new ScoutCliError("--attach-diff may appear only once");
      const rev = current.slice("--attach-diff=".length).trim();
      if (!rev) missingFlagValue("--attach-diff");
      attachDiff = rev;
      continue;
    }
    if (current === "--attach-file" || current.startsWith("--attach-file=")) {
      const value = parseAskFlagValue(parsed.args, index, "--attach-file");
      if (!value.value.trim() || value.value.startsWith("--")) missingFlagValue("--attach-file");
      attachFiles.push(value.value.trim());
      index = value.nextIndex;
      continue;
    }
    if (current === "--a2a-token" || current.startsWith("--a2a-token=")) {
      if (a2aToken) throw new ScoutCliError("--a2a-token may appear only once");
      const value = parseAskFlagValue(parsed.args, index, "--a2a-token");
      if (!value.value.trim()) missingFlagValue("--a2a-token");
      a2aToken = value.value.trim();
      index = value.nextIndex;
      continue;
    }
    if (current === "--a2a-issuer" || current.startsWith("--a2a-issuer=")) {
      if (a2aIssuer) throw new ScoutCliError("--a2a-issuer may appear only once");
      const value = parseAskFlagValue(parsed.args, index, "--a2a-issuer");
      if (!value.value.trim()) missingFlagValue("--a2a-issuer");
      a2aIssuer = value.value.trim();
      index = value.nextIndex;
      continue;
    }
    if (current.startsWith("-")) throw new ScoutCliError(unknownScoutFlagMessage("ask", current));
    firstMessageIndex ??= index;
    messageParts.push(current);
  }

  // Only the first positional before -- can designate a remote recipient.
  const looksRemote = (value: string) => /^https?:\/\//i.test(value.trim());
  if (firstMessageIndex !== undefined && looksRemote(messageParts[0]!) && !/\s/.test(messageParts[0]!.trim())) {
    if (targetLabel) incompatible.add("--to");
    targetLabel = messageParts.shift()!.trim();
    targets.push(targetLabel);
  }
  let message = messageParts.join(" ").trim();
  const remoteUrlTargets = targets.filter(looksRemote);
  if (remoteUrlTargets.length > 0) {
    if (remoteUrlTargets.length !== targets.length) incompatible.add("--to (local target)");
    if (timeoutSeconds && replyMode !== "inline") incompatible.add("--timeout without --reply-mode inline");
    if (a2aToken && a2aIssuer) incompatible.add("--a2a-token with --a2a-issuer");
    if (incompatible.size) {
      throw new ScoutCliError(
        `Remote A2A URL asks cannot be combined with ${[...incompatible].join(", ")}. For local URL prompts put -- before the URL.`,
      );
    }
    const remoteOrigins = new Set(remoteUrlTargets.map(url => parseRemoteA2AUrl(url).origin));
    if (a2aToken && remoteOrigins.size > 1) {
      throw new ScoutCliError(
        "Explicit --a2a-token cannot be reused across multiple distinct remote A2A origins.",
      );
    }
  } else if (a2aToken || a2aIssuer) {
    throw new ScoutCliError("--a2a-token and --a2a-issuer require a remote A2A URL.");
  }
  harness = mergeRuntimeDimension("harness", harness, runtimeLiteralHarness);
  model = mergeRuntimeDimension("model", model, runtimeLiteralModel);
  reasoningEffort = mergeRuntimeDimension("reasoning effort", reasoningEffort, runtimeLiteralEffort);
  // Make `--to fable` / `--to @Fable` just work as a launch profile when no explicit --profile is set.
  if (
    !runtimeProfile
    && targetLabel
    && !isRemoteA2AUrl(targetLabel)
    && targets.length === 1
    && !completion
    && !relation
    && !aliasProject
    && !aliasHost
  ) {
    const profileFromTo = resolveRuntimeProfileFromTo(targetLabel);
    if (profileFromTo) {
      runtimeProfile = profileFromTo;
      targetLabel = null;
      targets.length = 0;
    }
  }
  if (onHost) {
    if (!rawProjectPath?.trim() && !runtimeProfile) {
      throw new ScoutCliError(`--on ${onHost} needs --project <path on ${onHost}>: the folder the new session starts in, as it exists on ${onHost}`);
    }
    if (targetLabel || existingTargetHandle) {
      throw new ScoutCliError(`--on ${onHost} starts a fresh session from --project; drop --to/--ref`);
    }
    // The path belongs to the other machine; resolving it here would bake in this machine's home and cwd.
    projectPath = rawProjectPath?.trim() || parsed.currentDirectory;
    session ??= "new";
  }
  if (!task.operator && !task.ref && !task.continue && !channel && !runtimeProfile && shouldInferCurrentProjectAskTarget({ targetLabel, projectPath, harness, model, reasoningEffort, role, session })) {
    projectPath = parsed.currentDirectory;
  }
  // Mixed recipients need their own session defaults regardless of --to order.
  if (
    (harness || model || reasoningEffort || (role && !targetLabel))
    && !session
    && !targets.some(target => parseScoutComposerRouteTarget(target)?.kind === "session_id")
  ) {
    session = "new";
  }
  if (!targetLabel && !task.operator && !task.ref && !task.continue && !projectPath && !runtimeProfile && !role && !channel) {
    const positional = message.match(/^@([^\s]+)(?:\s|$)/);
    if (positional && firstMessageIndex !== undefined) {
      // Context-root parsing removes tokens. Map this body token back to the
      // original argv so the refusal retains every flag, value and literal.
      let parsedIndex = 0;
      const rewritten = [...args];
      for (let index = 0; index < args.length; index++) {
        if (args[index] === "--context-root") { index++; continue; }
        if (args[index]!.startsWith("--context-root=")) continue;
        if (parsedIndex++ !== firstMessageIndex) continue;
        const rest = args[index]!.slice(positional[1]!.length + 1).trimStart();
        rewritten.splice(index, 1, "--to", positional[1]!, ...(rest ? [rest] : []));
        break;
      }
      throw new ScoutCliError(`positional recipients were removed; use ${renderScoutCommand("ask", rewritten)}`);
    }
  }
  if (decisionFile && (!task.operator || task.fyi)) throw new ScoutCliError("--decision requires an operator task expecting an answer");
  if (decisionFile && task.permission) throw new ScoutCliError("--decision cannot be combined with --permission: a permission request is its own card");
  // A callback file is read when the ask is sent; until then a stand-in checks
  // which flags it can be combined with.
  validateTaskAsk(callbackFile ? { ...task, callback: { code: "export default () => {};" } } : task, {
    to: targetLabel ?? undefined, channel,
    capability: !task.continue && Boolean(projectPath || runtimeProfile || (role && !targetLabel)),
    execution: Boolean(harness || model || reasoningEffort || onHost || projectPath || runtimeProfile || runtimeLiteral || (role && !targetLabel) || session || placement),
    relation: Boolean(relation),
  });
  if (runtimeProfile) {
    rejectUnsupportedRuntimeProfileEffort(runtimeProfile, reasoningEffort);
  }
  if ((model || reasoningEffort) && !harness && !runtimeProfile && !role) {
    throw new ScoutCliError("runtime_target_required: --model/--effort requires --harness, --runtime, or --profile");
  }
  if (message && promptFile) {
    rejectMixedBodySources("question");
  }
  if (!message && !promptFile) {
    throw new ScoutCliError("no question provided");
  }
  if ((aliasProject || aliasHost) && parseScoutComposerRouteTarget(targetLabel ?? "")?.kind !== "route_alias") {
    throw new ScoutCliError("--alias-project/--alias-host require --to alias:<name>");
  }
  if (sandbox && sandbox.profile !== "none" && placement === "foreground") {
    throw new ScoutCliError("--sandbox cannot be combined with --placement foreground");
  }
  if (executionMode === "work" && workload) {
    throw new ScoutCliError("--execution-mode work cannot be combined with --workload");
  }
  const effectiveExecutionMode = executionMode ?? (workload ? "workload" : undefined);
  if ((task.ref || task.fyi) && (effectiveExecutionMode || workload || sandbox)) {
    throw new ScoutCliError("--ref/--fyi cannot be combined with --execution-mode, --workload, or --sandbox");
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    agentName,
    task,
    ...(targets.length ? { targets } : {}),
    ...(image ? { image } : {}),
    ...(callbackFile ? { callbackFile } : {}),
    ...(decisionFile ? { decisionFile } : {}),
    ...(attachDiff !== undefined ? { attachDiff } : {}),
    ...(attachFiles.length ? { attachFiles } : {}),
    ...(targetLabel ? { targetLabel } : {}),
    ...(requestId ? { requestId } : {}),
    ...(completion ? { completion } : {}),
    ...(relation ? { relation } : {}),
    ...(existingTargetHandle ? { existingTargetHandle } : {}),
    ...(runtimeProfile ? { runtimeProfile } : {}),
    ...(runtimeLiteral ? { runtimeLiteral } : {}),
    ...(role ? { role } : {}),
    ...((runtimeLiteral || explicitHarnessFlag || explicitModelFlag || explicitEffortFlag) ? {
      executionSource: {
        ...(harness ? { harness: explicitHarnessFlag ? "flag" as const : "literal" as const } : {}),
        ...(model ? { model: explicitModelFlag ? "flag" as const : "literal" as const } : {}),
        ...(reasoningEffort
          ? { reasoningEffort: explicitEffortFlag ? "flag" as const : "literal" as const }
          : {}),
      },
    } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    targetRef,
    projectPath,
    channel,
    harness,
    session,
    timeoutSeconds,
    replyMode,
    placement,
    ...(effectiveExecutionMode ? { executionMode: effectiveExecutionMode } : {}),
    ...(workload ? { workload } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(labels.length ? { labels } : {}),
    message,
    promptFile,
    aliasProject,
    aliasHost,
    ...(onHost ? { onHost } : {}),
    ...(a2aToken ? { a2aToken } : {}),
    ...(a2aIssuer ? { a2aIssuer } : {}),
    ...(noDirectFallback ? { noDirectFallback: true } : {}),
  };
}

/** The shortcut has exactly the same validation and task semantics as ask. */
export function parseImplicitAskCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutImplicitAskCommandOptions {
  return parseAskCommandOptions(args, defaultCurrentDirectory);
}

export function parseWatchCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutWatchCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let agentName: string | null = null;
  let channel: string | undefined;
  let conversationId: string | undefined;
  let since: number | undefined;
  let limit: number | undefined;
  let once = false;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--as" || current.startsWith("--as=")) {
      const value = parseFlagValue(parsed.args, index, "--as");
      agentName = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--channel" || current.startsWith("--channel=")) {
      const value = parseFlagValue(parsed.args, index, "--channel");
      channel = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--conversation" || current.startsWith("--conversation=")) {
      const value = parseFlagValue(parsed.args, index, "--conversation");
      conversationId = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--since" || current.startsWith("--since=")) {
      const value = parseFlagValue(parsed.args, index, "--since");
      since = parseSinceTimestamp(value.value);
      index = value.nextIndex;
      continue;
    }
    if (current === "--limit" || current.startsWith("--limit=")) {
      const value = parseFlagValue(parsed.args, index, "--limit");
      const parsedLimit = Number.parseInt(value.value, 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
        throw new ScoutCliError(`invalid limit: ${value.value}`);
      }
      limit = parsedLimit;
      index = value.nextIndex;
      continue;
    }
    if (current === "--once") {
      once = true;
      continue;
    }
    unexpectedArgs("watch", args);
  }

  if (channel && conversationId) {
    throw new ScoutCliError("provide either --channel or --conversation, not both");
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    agentName,
    channel,
    conversationId,
    since,
    limit,
    once,
  };
}

export function parseChannelCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutChannelCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let channel: string | undefined;
  let latest: number | undefined;
  let markRead = false;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--channel" || current.startsWith("--channel=")) {
      const value = parseFlagValue(parsed.args, index, "--channel");
      channel = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--latest" || current.startsWith("--latest=")) {
      const value = parseFlagValue(parsed.args, index, "--latest");
      const parsedLimit = Number.parseInt(value.value, 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
        throw new ScoutCliError(`invalid latest count: ${value.value}`);
      }
      latest = parsedLimit;
      index = value.nextIndex;
      continue;
    }
    if (current === "--mark-read" || current === "--read" || current === "--clear") {
      markRead = true;
      continue;
    }
    if (!current.startsWith("-") && !channel) {
      channel = current;
      continue;
    }
    unexpectedArgs("channel", args);
  }

  if (latest && markRead) {
    throw new ScoutCliError("provide either --latest or --mark-read, not both");
  }

  if (channel && !latest && !markRead) {
    throw new ScoutCliError("channel name is only valid with --latest or --mark-read");
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    channel,
    latest,
    markRead,
  };
}

export function parseInboxCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutInboxCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let agentName: string | null = null;
  let latest = 10;
  let since: number | undefined;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--as" || current.startsWith("--as=")) {
      const value = parseFlagValue(parsed.args, index, "--as");
      agentName = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--latest" || current.startsWith("--latest=") || current === "--limit" || current.startsWith("--limit=")) {
      const flag = current === "--limit" || current.startsWith("--limit=") ? "--limit" : "--latest";
      const value = parseFlagValue(parsed.args, index, flag);
      const parsedLimit = Number.parseInt(value.value, 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
        throw new ScoutCliError(`invalid latest count: ${value.value}`);
      }
      latest = parsedLimit;
      index = value.nextIndex;
      continue;
    }
    if (current === "--since" || current.startsWith("--since=")) {
      const value = parseFlagValue(parsed.args, index, "--since");
      since = parseSinceTimestamp(value.value);
      index = value.nextIndex;
      continue;
    }
    unexpectedArgs("inbox", args);
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    agentName,
    latest,
    since,
  };
}

export function parseLatestCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutLatestCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let agentId: string | undefined;
  let actorId: string | undefined;
  let channel: string | undefined;
  let conversationId: string | undefined;
  let limit = 12;
  let messages = false;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--agent" || current.startsWith("--agent=")) {
      const value = parseFlagValue(parsed.args, index, "--agent");
      agentId = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--actor" || current.startsWith("--actor=")) {
      const value = parseFlagValue(parsed.args, index, "--actor");
      actorId = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--channel" || current.startsWith("--channel=")) {
      const value = parseFlagValue(parsed.args, index, "--channel");
      channel = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--conversation" || current.startsWith("--conversation=")) {
      const value = parseFlagValue(parsed.args, index, "--conversation");
      conversationId = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--limit" || current.startsWith("--limit=")) {
      const value = parseFlagValue(parsed.args, index, "--limit");
      const parsedLimit = Number.parseInt(value.value, 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
        throw new ScoutCliError(`invalid limit: ${value.value}`);
      }
      limit = parsedLimit;
      index = value.nextIndex;
      continue;
    }
    if (current === "--messages") {
      messages = true;
      continue;
    }
    unexpectedArgs("latest", args);
  }

  if (channel && conversationId) {
    throw new ScoutCliError("provide either --channel or --conversation, not both");
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    agentId,
    actorId,
    channel,
    conversationId,
    limit,
    messages,
  };
}

export function parseCardCreateCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutCardCreateCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let projectPath: string | null = null;
  let agentName: string | undefined;
  let displayName: string | undefined;
  let harness: string | undefined;
  let model: string | undefined;
  let provider: string | undefined;
  let reasoningEffort: string | undefined;
  let permissionProfile: string | undefined;
  let requesterId: string | null = null;
  let noInput = false;
  let oneTimeUse = false;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--name" || current.startsWith("--name=")) {
      const value = parseFlagValue(parsed.args, index, "--name");
      agentName = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--display-name" || current.startsWith("--display-name=")) {
      const value = parseFlagValue(parsed.args, index, "--display-name");
      displayName = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--harness" || current.startsWith("--harness=")) {
      const value = parseFlagValue(parsed.args, index, "--harness");
      harness = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--model" || current.startsWith("--model=")) {
      const value = parseFlagValue(parsed.args, index, "--model");
      model = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--provider" || current.startsWith("--provider=")) {
      const value = parseFlagValue(parsed.args, index, "--provider");
      provider = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--reasoning-effort" || current.startsWith("--reasoning-effort=")) {
      const value = parseFlagValue(parsed.args, index, "--reasoning-effort");
      reasoningEffort = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--effort" || current.startsWith("--effort=")) {
      const value = parseFlagValue(parsed.args, index, "--effort");
      reasoningEffort = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--permission-profile" || current.startsWith("--permission-profile=")) {
      const value = parseFlagValue(parsed.args, index, "--permission-profile");
      permissionProfile = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--as" || current.startsWith("--as=")) {
      const value = parseFlagValue(parsed.args, index, "--as");
      requesterId = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--path" || current.startsWith("--path=")) {
      const value = parseFlagValue(parsed.args, index, "--path");
      if (projectPath) {
        throw new ScoutCliError("project path was provided more than once");
      }
      projectPath = resolve(value.value);
      index = value.nextIndex;
      continue;
    }
    if (current === "--no-input") {
      noInput = true;
      continue;
    }
    if (current === "--one-time") {
      oneTimeUse = true;
      continue;
    }
    if (current.startsWith("--")) {
      unexpectedArgs("card create", args);
    }
    if (projectPath) {
      throw new ScoutCliError(`unexpected arguments for card create: ${args.join(" ")}`);
    }
    projectPath = resolve(current);
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    projectPath: projectPath ?? parsed.currentDirectory,
    agentName,
    displayName,
    harness,
    model,
    provider,
    reasoningEffort,
    permissionProfile,
    requesterId,
    noInput,
    oneTimeUse,
  };
}

export function parseMonitorCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutMonitorCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let channel: string | undefined;
  let limit = 12;
  let intervalMs = 1_500;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--channel" || current.startsWith("--channel=")) {
      const value = parseFlagValue(parsed.args, index, "--channel");
      channel = value.value;
      index = value.nextIndex;
      continue;
    }
    if (current === "--limit" || current.startsWith("--limit=")) {
      const value = parseFlagValue(parsed.args, index, "--limit");
      const parsedLimit = Number.parseInt(value.value, 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit <= 0) {
        throw new ScoutCliError(`invalid limit: ${value.value}`);
      }
      limit = parsedLimit;
      index = value.nextIndex;
      continue;
    }
    if (current === "--interval" || current.startsWith("--interval=")) {
      const value = parseFlagValue(parsed.args, index, "--interval");
      const parsedInterval = Number.parseInt(value.value, 10);
      if (!Number.isFinite(parsedInterval) || parsedInterval < 250) {
        throw new ScoutCliError(`invalid interval: ${value.value}`);
      }
      intervalMs = parsedInterval;
      index = value.nextIndex;
      continue;
    }
    unexpectedArgs("monitor", args);
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    channel,
    limit,
    intervalMs,
  };
}

/** Optional interpretation of a read command's facts. */
export type ScoutInterpretOptions = {
  /** Who interprets. Absent: facts only, no inference. */
  interpret?: string;
  question?: string;
  /** Runtime for the interpreter's session. */
  runtime?: string;
};

const INTERPRET_FLAGS = [["--interpret", "interpret"], ["--question", "question"], ["--runtime", "runtime"]] as const;

/** Reads one interpretation flag into `into`. Returns the last index used, or null when it is another flag. */
function takeInterpretFlag(args: string[], index: number, into: ScoutInterpretOptions): number | null {
  const current = args[index] ?? "";
  const match = INTERPRET_FLAGS.find(([flag]) => current === flag || current.startsWith(`${flag}=`));
  if (!match) return null;
  const [flag, key] = match;
  if (into[key] !== undefined) {
    throw new ScoutCliError(`${flag} may appear only once`);
  }
  const value = parseFlagValue(args, index, flag);
  const trimmed = value.value.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    missingFlagValue(flag);
  }
  into[key] = trimmed;
  return value.nextIndex;
}

function requireInterpretForItsFlags(options: ScoutInterpretOptions): void {
  if (options.interpret !== undefined) return;
  for (const [flag, key] of INTERPRET_FLAGS) {
    if (options[key] !== undefined) throw new ScoutCliError(`${flag} needs --interpret`);
  }
}

export type ScoutRadarCommandOptions = ContextRootOptions & ScoutInterpretOptions & {
  on?: string;
  allHosts: boolean;
  project?: string;
  query?: string;
  model?: string;
  activeOnly: boolean;
  all: boolean;
  maxAgeSeconds?: number;
  limit?: number;
  json: boolean;
};

export type ScoutPeekCommandOptions = ContextRootOptions & ScoutInterpretOptions & {
  on?: string;
  ref: string;
  harness?: string;
  nodeId?: string;
  watch: boolean;
  until?: ObservedSessionWatchCondition;
  timeoutSeconds: number;
  json: boolean;
};

const WATCH_CONDITION_VALUES: readonly ObservedSessionWatchCondition[] = ["idle", "changed", "blocked"];

export function resolveRadarProjectFilter(rawValue: string, currentDirectory: string, homeDir = homedir()): string {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    missingFlagValue("--project");
  }
  if (trimmed === "~") {
    return resolve(homeDir);
  }
  if (trimmed.startsWith("~/")) {
    return resolve(homeDir, trimmed.slice(2));
  }
  if (
    trimmed === "."
    || trimmed === ".."
    || trimmed.startsWith("./")
    || trimmed.startsWith("../")
    || trimmed.startsWith("/")
  ) {
    return resolve(currentDirectory, trimmed);
  }
  return trimmed;
}

const RADAR_SINCE_DURATION_RE = /^(\d+(?:\.\d+)?)(s|m|h|d)$/i;
const RADAR_MAX_AGE_SECONDS_CAP = 365 * 86_400;

export function parseRadarSinceSeconds(rawValue: string): number {
  const trimmed = rawValue.trim();
  const match = RADAR_SINCE_DURATION_RE.exec(trimmed);
  if (!match) {
    throw new ScoutCliError(`invalid --since duration: ${rawValue} (expected e.g. 30m, 2h, 24h, 7d)`);
  }
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const multiplier = unit === "s" ? 1 : unit === "m" ? 60 : unit === "h" ? 3_600 : 86_400;
  const seconds = Math.round(amount * multiplier);
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > RADAR_MAX_AGE_SECONDS_CAP) {
    throw new ScoutCliError(`invalid --since duration: ${rawValue} (must be between 1s and 365d)`);
  }
  return seconds;
}

export function parseRadarCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutRadarCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let on: string | undefined;
  let allHosts = false;
  const interpretation: ScoutInterpretOptions = {};
  let rawProject: string | undefined;
  let query: string | undefined;
  let model: string | undefined;
  let activeOnly = false;
  let all = false;
  let maxAgeSeconds: number | undefined;
  let limit: number | undefined;
  let json = false;

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--active") {
      activeOnly = true;
      continue;
    }
    if (current === "--all") {
      all = true;
      continue;
    }
    if (current === "--all-hosts") {
      allHosts = true;
      continue;
    }
    if (current === "--json") {
      json = true;
      continue;
    }
    const interpretIndex = takeInterpretFlag(parsed.args, index, interpretation);
    if (interpretIndex !== null) {
      index = interpretIndex;
      continue;
    }
    if (current === "--since" || current.startsWith("--since=")) {
      if (maxAgeSeconds !== undefined) {
        throw new ScoutCliError("--since may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--since");
      if (!value.value.trim() || value.value.startsWith("-")) {
        missingFlagValue("--since");
      }
      maxAgeSeconds = parseRadarSinceSeconds(value.value);
      index = value.nextIndex;
      continue;
    }
    if (
      current === "--on"
      || current.startsWith("--on=")
      || current === "--host"
      || current.startsWith("--host=")
      || current === "--machine"
      || current.startsWith("--machine=")
    ) {
      const flag = current.startsWith("--host") ? "--host" : current.startsWith("--machine") ? "--machine" : "--on";
      if (on !== undefined) {
        throw new ScoutCliError(`${flag} may appear only once`);
      }
      const value = parseFlagValue(parsed.args, index, flag);
      const trimmed = value.value.trim();
      if (!trimmed || trimmed.startsWith("-")) {
        missingFlagValue(flag);
      }
      on = trimmed;
      index = value.nextIndex;
      continue;
    }
    if (current === "--project" || current.startsWith("--project=")) {
      if (rawProject !== undefined) {
        throw new ScoutCliError("--project may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--project");
      if (!value.value.trim() || value.value.startsWith("--")) {
        missingFlagValue("--project");
      }
      rawProject = value.value.trim();
      index = value.nextIndex;
      continue;
    }
    if (current === "--query" || current.startsWith("--query=")) {
      if (query !== undefined) {
        throw new ScoutCliError("--query may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--query");
      const trimmed = value.value.trim();
      if (!trimmed || trimmed.startsWith("--")) {
        missingFlagValue("--query");
      }
      if (trimmed.length > 300 || /[\x00-\x1f]/u.test(trimmed)) {
        throw new ScoutCliError("invalid query filter");
      }
      query = trimmed;
      index = value.nextIndex;
      continue;
    }
    if (current === "--model" || current.startsWith("--model=")) {
      if (model !== undefined) {
        throw new ScoutCliError("--model may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--model");
      const trimmed = value.value.trim();
      if (!trimmed || trimmed.startsWith("-")) {
        missingFlagValue("--model");
      }
      if (trimmed.length > 96 || /[\x00-\x1f]/u.test(trimmed)) {
        throw new ScoutCliError("invalid model filter");
      }
      model = trimmed;
      index = value.nextIndex;
      continue;
    }
    if (current === "--limit" || current.startsWith("--limit=")) {
      if (limit !== undefined) {
        throw new ScoutCliError("--limit may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--limit");
      const parsedLimit = Number(value.value);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new ScoutCliError(`invalid limit: ${value.value} (expected an integer between 1 and 100)`);
      }
      limit = parsedLimit;
      index = value.nextIndex;
      continue;
    }
    unexpectedArgs("radar", args);
  }

  if (allHosts && on !== undefined) {
    throw new ScoutCliError("--all-hosts cannot be combined with --on");
  }
  requireInterpretForItsFlags(interpretation);
  if (all && maxAgeSeconds !== undefined) {
    throw new ScoutCliError("--all cannot be combined with --since");
  }

  const project = rawProject !== undefined
    ? (on !== undefined || allHosts ? rawProject : resolveRadarProjectFilter(rawProject, parsed.currentDirectory))
    : undefined;

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    on,
    allHosts,
    ...interpretation,
    project,
    query,
    model,
    activeOnly,
    all,
    maxAgeSeconds,
    limit,
    json,
  };
}

export function parsePeekCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutPeekCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let on: string | undefined;
  let ref: string | undefined;
  let harness: string | undefined;
  let nodeId: string | undefined;
  let watch = false;
  let until: ObservedSessionWatchCondition | undefined;
  let explicitTimeout: number | undefined;
  let json = false;
  const interpretation: ScoutInterpretOptions = {};

  for (let index = 0; index < parsed.args.length; index += 1) {
    const current = parsed.args[index] ?? "";
    if (current === "--watch") {
      watch = true;
      continue;
    }
    if (current === "--json") {
      json = true;
      continue;
    }
    if (
      current === "--on"
      || current.startsWith("--on=")
      || current === "--host"
      || current.startsWith("--host=")
      || current === "--machine"
      || current.startsWith("--machine=")
    ) {
      const flag = current.startsWith("--host") ? "--host" : current.startsWith("--machine") ? "--machine" : "--on";
      if (on !== undefined) {
        throw new ScoutCliError(`${flag} may appear only once`);
      }
      const value = parseFlagValue(parsed.args, index, flag);
      const trimmed = value.value.trim();
      if (!trimmed || trimmed.startsWith("-")) {
        missingFlagValue(flag);
      }
      on = trimmed;
      index = value.nextIndex;
      continue;
    }
    if (current === "--harness" || current.startsWith("--harness=")) {
      if (harness !== undefined) {
        throw new ScoutCliError("--harness may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--harness");
      const trimmed = value.value.trim();
      if (!trimmed || trimmed.startsWith("-")) {
        missingFlagValue("--harness");
      }
      harness = trimmed;
      index = value.nextIndex;
      continue;
    }
    if (current === "--node" || current.startsWith("--node=")) {
      if (nodeId !== undefined) {
        throw new ScoutCliError("--node may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--node");
      const trimmed = value.value.trim();
      if (!trimmed || trimmed.startsWith("-")) {
        missingFlagValue("--node");
      }
      nodeId = trimmed;
      index = value.nextIndex;
      continue;
    }
    const interpretIndex = takeInterpretFlag(parsed.args, index, interpretation);
    if (interpretIndex !== null) {
      index = interpretIndex;
      continue;
    }
    if (current === "--until" || current.startsWith("--until=")) {
      if (until !== undefined) {
        throw new ScoutCliError("--until may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--until");
      const normalized = value.value.trim() as ObservedSessionWatchCondition;
      if (!WATCH_CONDITION_VALUES.includes(normalized)) {
        throw new ScoutCliError(`invalid --until condition: ${value.value} (expected idle, changed, or blocked)`);
      }
      until = normalized;
      index = value.nextIndex;
      continue;
    }
    if (current === "--timeout" || current.startsWith("--timeout=")) {
      if (explicitTimeout !== undefined) {
        throw new ScoutCliError("--timeout may appear only once");
      }
      const value = parseFlagValue(parsed.args, index, "--timeout");
      const parsedTimeout = Number(value.value);
      if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0 || parsedTimeout > 3_600) {
        throw new ScoutCliError("--timeout must be a positive number of seconds (up to 3600)");
      }
      explicitTimeout = parsedTimeout;
      index = value.nextIndex;
      continue;
    }
    if (current.startsWith("-")) {
      unexpectedArgs("peek", args);
    }
    if (ref !== undefined) {
      unexpectedArgs("peek", args);
    }
    ref = current;
  }

  if (!ref) {
    throw new ScoutCliError("peek requires a session <ref> (try: scout radar)");
  }
  requireInterpretForItsFlags(interpretation);
  if (until !== undefined && !watch) {
    throw new ScoutCliError("--until requires --watch");
  }
  if (explicitTimeout !== undefined && !watch) {
    throw new ScoutCliError("--timeout requires --watch");
  }

  return {
    currentDirectory: parsed.currentDirectory,
    args: parsed.args,
    on,
    ref,
    harness,
    nodeId,
    watch,
    until: watch ? (until ?? "idle") : undefined,
    timeoutSeconds: explicitTimeout ?? 120,
    ...interpretation,
    json,
  };
}
