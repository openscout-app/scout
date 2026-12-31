import { renderScoutCommand } from "./removed-verbs.ts";
import { parseTaskSubject, validateTaskAsk, type ObservedSessionWatchCondition, type ScoutTaskAsk } from "@openscout/protocol";
import { parseSetupCommandOptions as parseLifecycleSetupOptions } from "../../bin/lifecycle-preflight.mjs";
import { parseRadarSinceSeconds, resolveRadarProjectFilter } from "../lib/core/radar-filters.ts";
import { resolve } from "node:path";

export { parseRadarSinceSeconds, resolveRadarProjectFilter };

import {
  epochMs,
  type ScoutCompletionRequest,
  type ScoutCompletionRelation,
  normalizeAgentSelectorSegment,
  normalizeReservedRuntimeProfileId,
  normalizeRuntimeProfileReasoningEffort,
  normalizeScoutLaunchableHarness,
  parseScoutRuntimeSpec,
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
import { isRemoteA2AUrl, parseRemoteA2AUrl } from "../lib/core/a2a/url.ts";

import { parseContextRootCommandOptions, parseContextRootPrefix, type ContextRootOptions } from "./context-root-option.ts";
export { parseContextRootCommandOptions };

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
  runContract?: string;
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
  session?: "new" | "fork";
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
  if (value === "new" || value === "fork") {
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

function rejectUnsupportedRuntimeProfileEffort(
  profile: string,
  reasoningEffort: string | undefined,
): void {
  // These profiles expose no effort selector through their ACP transports.
  if (reasoningEffort && ["kimi", "oc", "opencode", "deepseek", "dsf"].includes(profile)) {
    throw new ScoutCliError(
      `reasoning_effort_harness_mismatch: ${profile} runtime profile does not support reasoning effort through its ACP transport`,
    );
  }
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
    const current = parsed.args[index];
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

export function parseAskCommandOptions(
  args: string[],
  defaultCurrentDirectory: string,
): ScoutAskCommandOptions {
  const parsed = parseContextRootPrefix(args, defaultCurrentDirectory);
  let agentName: string | null = null;
  let runContract: string | undefined;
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
  let literal: ReturnType<typeof parseRuntimeLiteralFlag> | undefined;
  let model: string | undefined;
  let reasoningEffort: string | undefined;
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
    const [flag] = current.split("=", 1);
    if (current.startsWith("-")) {
      if (!remoteFlags.has(flag)) incompatible.add(flag);
      if (replyMode && (flag === "--reply-mode" || flag === "--no-wait")) incompatible.add("multiple reply modes");
      if (timeoutSeconds && flag === "--timeout") incompatible.add("multiple --timeout values");
    }
    const take = () => {
      if (current !== flag) return current.slice(flag.length + 1);
      const value = parsed.args[++index];
      if (!value?.trim() || value.startsWith("--")) missingFlagValue(flag);
      return value;
    };
    const required = () => {
      const value = take();
      if (!value.trim() || value.startsWith("--")) missingFlagValue(flag);
      return value;
    };
    switch (current) {
      case "--operator": task.operator = true; continue;
      case "--fyi": task.fyi = true; continue;
      case "--notify": task.notify = true; continue;
      case "--cancel": task.cancel = true; continue;
      case "--steer": task.steer = true; continue;
      case "--permission": task.permission = true; continue;
    }
    switch (flag) {
      case "--continue": {
        const value = required();
        if (task.continue) throw new ScoutCliError("--continue may appear only once");
        task.continue = value.trim().replace(/^ref:/, "");
        continue;
      }
      case "--default-action": task.defaultAction = required(); continue;
      case "--window": task.window = Number(required()); continue;
      case "--option": (task.options ??= []).push(required()); continue;
      case "--because": task.because = required(); continue;
      case "--skill": {
        const value = required();
        if (task.skill) throw new ScoutCliError("--skill may appear only once");
        task.skill = value;
        continue;
      }
      case "--subject": {
        const value = required();
        if (task.subject) throw new ScoutCliError("--subject may appear only once");
        try { task.subject = parseTaskSubject(value); } catch (error) { throw new ScoutCliError((error as Error).message); }
        continue;
      }
      case "--callback": {
        const value = required();
        if (callbackFile) throw new ScoutCliError("--callback may appear only once");
        callbackFile = resolveInputFilePath(parsed.currentDirectory, value);
        continue;
      }
      case "--image": image = resolveInputFilePath(parsed.currentDirectory, required()); continue;
      case "--decision": {
        const value = required();
        if (decisionFile) throw new ScoutCliError("--decision may appear only once");
        const hash = value.lastIndexOf("#");
        decisionFile = hash > 0
          ? `${resolveInputFilePath(parsed.currentDirectory, value.slice(0, hash))}${value.slice(hash)}`
          : resolveInputFilePath(parsed.currentDirectory, value);
        continue;
      }
    }
    if (flag === "--completion") {
      const value = take();
      if (value !== "explicit") throw new ScoutCliError("--completion must be explicit");
      completion = { mode: "explicit" };
      continue;
    }
    if (flag === "--join-to" || flag === "--continue-for") {
      const value = take();
      if (relation) throw new ScoutCliError("--join-to and --continue-for are mutually exclusive and may appear only once");
      if (!value.trim()) throw new ScoutCliError(`${flag} requires a parent flight id`);
      relation = { kind: flag === "--join-to" ? "joined" : "continuation", parentFlightId: value.trim() };
      continue;
    }
    if (flag === "--run-contract") {
      runContract = take();
      continue;
    }
    if (flag === "--request-id") {
      const value = take();
      requestId = value.trim();
      if (!requestId || requestId.length > 256) throw new ScoutCliError("--request-id must contain 1 to 256 characters");
      continue;
    }
    if (flag === "--as") {
      agentName = take();
      continue;
    }
    if (flag === "--to") {
      const value = required();
      const sessionId = nativeSessionUuid(value);
      const target = sessionId ? `session:${sessionId}` : value;
      targetLabel ??= target;
      targets.push(target);
      continue;
    }
    if (flag === "--profile") {
      const value = take();
      runtimeProfile = parseRuntimeProfileFlag(value);
      continue;
    }
    if (flag === "--runtime") {
      const value = take();
      literal = parseRuntimeLiteralFlag(value);
      runtimeLiteral = value;
      continue;
    }
    if (flag === "--role") {
      const value = take();
      role = value.trim();
      if (!role) missingFlagValue("--role");
      continue;
    }
    if (flag === "--model") {
      const value = take();
      model = value.trim();
      if (!model) missingFlagValue("--model");
      continue;
    }
    if (flag === "--effort" || flag === "--reasoning-effort") {
      const value = take();
      reasoningEffort = parseRuntimeProfileEffortFlag(value);
      continue;
    }
    if (flag === "--ref") {
      const value = take();
      if (targetRef) throw new ScoutCliError("--ref may appear only once");
      targetRef = value.replace(/^ref:/, "");
      task.ref = targetRef;
      continue;
    }
    if (flag === "--project") {
      const value = take();
      rawProjectPath = value;
      projectPath = resolveInputFilePath(parsed.currentDirectory, value);
      continue;
    }
    if (flag === "--on" || flag === "--host") {
      const value = required();
      onHost = value.trim();
      continue;
    }
    if (flag === "--channel") {
      channel = take();
      continue;
    }
    if (flag === "--harness") {
      const value = take();
      harness = normalizeScoutLaunchableHarness(value) ?? value;
      continue;
    }
    if (flag === "--alias-project") {
      const value = take();
      aliasProject = resolveInputFilePath(parsed.currentDirectory, value);
      continue;
    }
    if (flag === "--alias-host") {
      aliasHost = take();
      continue;
    }
    if (flag === "--session") {
      const value = take();
      session = mergeAskSessionPreference(
        session,
        parseAskSessionPreference(value),
      );
      continue;
    }
    if (current === "--new") {
      session = mergeAskSessionPreference(session, "new");
      continue;
    }
    if (flag === "--timeout") {
      const value = take();
      const parsedTimeout = Number(value);
      if (!Number.isInteger(parsedTimeout) || parsedTimeout <= 0 || parsedTimeout > MAX_INLINE_ASK_TIMEOUT_SECONDS) {
        throw new ScoutCliError(`invalid timeout: ${value} (must be between 1 and ${MAX_INLINE_ASK_TIMEOUT_SECONDS} seconds)`);
      }
      timeoutSeconds = parsedTimeout;
      continue;
    }
    if (flag === "--reply-mode") {
      const value = take();
      if (value !== "inline" && value !== "notify" && value !== "none") {
        throw new ScoutCliError(`invalid reply mode: ${value}`);
      }
      replyMode = value;
      continue;
    }
    if (current === "--no-wait") {
      replyMode = "none";
      continue;
    }
    if (flag === "--sandbox") {
      const value = take();
      const trimmed = value.trim();
      if (trimmed !== "none" && !validateSandboxProfileName(trimmed)) {
        throw new ScoutCliError(`invalid sandbox profile: ${value}`);
      }
      if (sandbox && sandbox.profile !== trimmed) {
        throw new ScoutCliError(`conflicting sandbox profile: ${sandbox.profile} and ${trimmed}`);
      }
      sandbox = { profile: trimmed };
      continue;
    }
    if (flag === "--execution-mode") {
      const value = take();
      const trimmed = value.trim();
      if (!isExecutionMode(trimmed)) {
        throw new ScoutCliError(`invalid execution mode: ${value} (expected work or workload)`);
      }
      if (executionMode && executionMode !== trimmed) {
        throw new ScoutCliError(`conflicting execution mode: ${executionMode} and ${trimmed}`);
      }
      executionMode = trimmed;
      continue;
    }
    if (flag === "--workload") {
      const value = take();
      const trimmed = value.trim();
      if (!validateWorkloadSlug(trimmed)) {
        throw new ScoutCliError(`invalid workload slug: ${value}`);
      }
      if (workload && workload !== trimmed) {
        throw new ScoutCliError(`conflicting workload slug: ${workload} and ${trimmed}`);
      }
      workload = trimmed;
      continue;
    }
    if (flag === "--placement") {
      const value = take();
      if (
        value !== "background"
        && value !== "foreground"
        && value !== "attached"
        && value !== "sandboxed"
      ) {
        throw new ScoutCliError(`invalid placement: ${value}`);
      }
      if (placement && placement !== value) {
        throw new ScoutCliError(`conflicting placement: ${placement} and ${value}`);
      }
      placement = value;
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
    if (flag === "--label" || flag === "--labels") {
      const value = take();
      appendLabelValues(labels, value);
      continue;
    }
    if (flag === "--prompt-file" || flag === "--body-file") {
      if (promptFile) {
        throw new ScoutCliError("prompt file was provided more than once");
      }
      const value = take();
      promptFile = resolveInputFilePath(parsed.currentDirectory, value);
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
    if (flag === "--attach-file") {
      const value = required();
      attachFiles.push(value.trim());
      continue;
    }
    if (flag === "--a2a-token") {
      if (a2aToken) throw new ScoutCliError("--a2a-token may appear only once");
      const value = take();
      if (!value.trim()) missingFlagValue("--a2a-token");
      a2aToken = value.trim();
      continue;
    }
    if (flag === "--a2a-issuer") {
      if (a2aIssuer) throw new ScoutCliError("--a2a-issuer may appear only once");
      const value = take();
      if (!value.trim()) missingFlagValue("--a2a-issuer");
      a2aIssuer = value.trim();
      continue;
    }
    if (current.startsWith("-")) throw new ScoutCliError(unknownScoutFlagMessage("ask", current));
    firstMessageIndex ??= index;
    messageParts.push(current);
  }

  // Only the first positional before -- can designate a remote recipient.
  const looksRemote = (value: string) => /^https?:\/\//i.test(value.trim());
  const firstPart = messageParts[0]?.trim();
  if (firstMessageIndex !== undefined && firstPart && looksRemote(firstPart) && !/\s/.test(firstPart)) {
    if (targetLabel) incompatible.add("--to");
    messageParts.shift();
    targetLabel = firstPart;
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
  const explicitHarnessFlag = harness !== undefined;
  const explicitModelFlag = model !== undefined;
  const explicitEffortFlag = reasoningEffort !== undefined;
  harness = mergeRuntimeDimension("harness", harness, literal?.harness);
  model = mergeRuntimeDimension("model", model, literal?.model);
  reasoningEffort = mergeRuntimeDimension("reasoning effort", reasoningEffort, literal?.reasoningEffort);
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
  const isExactSessionCliTarget = (candidate: string | null | undefined): boolean => {
    const trimmed = candidate?.trim();
    if (!trimmed) return false;
    return Boolean(nativeSessionUuid(trimmed) || parseScoutComposerRouteTarget(trimmed)?.kind === "session_id");
  };
  const allTargetsAreExactSession = targets.length > 0 && targets.every((item) => isExactSessionCliTarget(item));
  if (session === "fork" && !allTargetsAreExactSession) {
    throw new ScoutCliError("--session fork requires an exact session target (--to session:<id> or <nodeId>/<harness>/<id>)");
  }
  if (onHost) {
    const isCloud = onHost.trim().toLowerCase() === "cloud";
    if (allTargetsAreExactSession && !isCloud) {
      // `--on <host>` qualifies which mesh host owns the addressed session;
      // keep rawProjectPath un-resolved so a remote path stays verbatim.
      projectPath = rawProjectPath?.trim() || undefined;
    } else {
      if (!rawProjectPath?.trim() && !runtimeProfile && !isCloud) {
        throw new ScoutCliError(`--on ${onHost} needs --project <path on ${onHost}>: the folder the new session starts in, as it exists on ${onHost}`);
      }
      if (targetLabel || existingTargetHandle) {
        throw new ScoutCliError(
          isCloud
            ? `--on ${onHost} starts a fresh cloud session; drop --to/--ref`
            : `--on ${onHost} starts a fresh session from --project; drop --to/--ref`,
        );
      }
      // The path belongs to the other machine; resolving it here would bake in this machine's home and cwd.
      projectPath = rawProjectPath?.trim() || (isCloud ? "cloud" : parsed.currentDirectory);
      session ??= "new";
    }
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
        if (args[index].startsWith("--context-root=")) continue;
        if (parsedIndex++ !== firstMessageIndex) continue;
        const rest = args[index].slice(positional[1].length + 1).trimStart();
        rewritten.splice(index, 1, "--to", positional[1], ...(rest ? [rest] : []));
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
    capability: !allTargetsAreExactSession && !task.continue && Boolean(projectPath || runtimeProfile || (role && !targetLabel)),
    execution: allTargetsAreExactSession
      ? Boolean(model || reasoningEffort || runtimeProfile || runtimeLiteral || session === "new" || session === "fork" || placement)
      : Boolean(harness || model || reasoningEffort || onHost || projectPath || runtimeProfile || runtimeLiteral || (role && !targetLabel) || session || placement),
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
    ...(runContract !== undefined ? { runContract } : {}),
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
export const parseImplicitAskCommandOptions = parseAskCommandOptions;

// Only value flags consume the next token. Bare switches and positionals
// must still match the original token, including any "=" suffix.
function* commandTokens(args: string[]) {
  const rest = args.values();
  for (const current of rest) {
    const [flag] = current.split("=", 1);
    const take = (): string => {
      if (current !== flag) return current.slice(flag.length + 1);
      return rest.next().value || missingFlagValue(flag);
    };
    yield { current, flag, take };
  }
}

function positiveCount(value: string, label: "limit" | "latest count"): number {
  const count = Number.parseInt(value, 10);
  if (!Number.isFinite(count) || count <= 0) throw new ScoutCliError(`invalid ${label}: ${value}`);
  return count;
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

  for (const { current, flag, take } of commandTokens(parsed.args)) {
    switch (flag) {
      case "--as": agentName = take(); continue;
      case "--channel": channel = take(); continue;
      case "--conversation": conversationId = take(); continue;
      case "--since": since = parseSinceTimestamp(take()); continue;
      case "--limit": limit = positiveCount(take(), "limit"); continue;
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

  for (const { current, flag, take } of commandTokens(parsed.args)) {
    switch (flag) {
      case "--channel": channel = take(); continue;
      case "--latest": latest = positiveCount(take(), "latest count"); continue;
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

  for (const { flag, take } of commandTokens(parsed.args)) {
    switch (flag) {
      case "--as": agentName = take(); continue;
      case "--limit":
      case "--latest": latest = positiveCount(take(), "latest count"); continue;
      case "--since": since = parseSinceTimestamp(take()); continue;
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

  for (const { current, flag, take } of commandTokens(parsed.args)) {
    switch (flag) {
      case "--agent": agentId = take(); continue;
      case "--actor": actorId = take(); continue;
      case "--channel": channel = take(); continue;
      case "--conversation": conversationId = take(); continue;
      case "--limit": limit = positiveCount(take(), "limit"); continue;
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

  for (const { current, flag, take } of commandTokens(parsed.args)) {
    switch (flag) {
      case "--name": agentName = take(); continue;
      case "--display-name": displayName = take(); continue;
      case "--harness": harness = take(); continue;
      case "--model": model = take(); continue;
      case "--provider": provider = take(); continue;
      case "--reasoning-effort":
      case "--effort": reasoningEffort = take(); continue;
      case "--permission-profile": permissionProfile = take(); continue;
      case "--as": requesterId = take(); continue;
      case "--path": {
        const value = take();
        if (projectPath) throw new ScoutCliError("project path was provided more than once");
        projectPath = resolve(value);
        continue;
      }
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
