import { resolve } from "node:path";

import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { claimedSessionHarness, claimedSessionId, resolveHumanAskSenderName, resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { PlayError } from "../../lib/core/play/document.ts";
import {
  assertExpectedPreview,
  preparePlay,
  readPlayStatus,
  runPlay,
  type PlayPreview,
  type PlayRunResult,
  type PlayStatus,
} from "../../lib/core/play/run.ts";
import { createPlayRuntime, type PlayRuntime } from "../../lib/core/play/runtime.ts";
import { resolveExplicitSessionId } from "../../lib/session-env.ts";

export const PLAY_COMMAND_HELP = [
  "Usage:",
  "  scout play <file.md> [--set <input>=<value>]... --dry-run [--json]",
  "  scout play <file.md> [--set <input>=<value>]... [--expect <preview-hash>] [--json]",
  "  scout play status <workId> [--json]",
  "  scout play wait <workId> [--timeout <sec>] [--json]",
  "",
  "Run a saved collaboration: one Markdown file that names who takes part and the",
  "brief they all receive. Each answers in a separate session, and you compare.",
  "",
  "Options:",
  "  --set <input>=<value>   Fill an input. A file name becomes its full path (repeatable)",
  "  --project <path>        Folder for fresh sessions (default: current directory)",
  "  --dry-run               Show the brief and each participant. Sends nothing",
  "  --expect <hash>         Run only if the preview hash is still the same",
  "  --request-id <id>       Retry the same run without sending twice",
  "  --timeout <sec>         How long wait waits (default 1800)",
  "  --json                  Print JSON",
  "",
  "A run needs every participant. If one fails, the play stays incomplete and",
  "shows the answers it has.",
  "",
  "Examples:",
  "  scout play plays/second-opinion.md --set question=\"Is this API ready?\" --dry-run",
  "  scout play plays/second-opinion.md --set question=\"Is this API ready?\" --expect <hash>",
  "  scout play wait work-play-1234abcd",
  "",
  "File format: https://github.com/openscout-app/scout/blob/main/docs/plays.md",
].join("\n");

const DEFAULT_WAIT_SECONDS = 1_800;

export type PlayCommandOptions =
  | {
    action: "run";
    file: string;
    set: Record<string, string>;
    project?: string;
    dryRun: boolean;
    expect?: string;
    requestId?: string;
  }
  | { action: "status"; workId: string }
  | { action: "wait"; workId: string; timeoutSeconds: number };

function usage(message: string): ScoutCliError {
  return new ScoutCliError(`${message} Run scout play --help for usage.`);
}

export function parsePlayCommandArgs(args: readonly string[]): PlayCommandOptions | null {
  if (args.length === 0 || args.includes("--help") || args.includes("-h") || args[0] === "help") return null;
  const positional: string[] = [];
  const set: Record<string, string> = Object.create(null) as Record<string, string>;
  const values = new Map<string, string>();
  let dryRun = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--json") continue;
    if (arg === "--dry-run") { dryRun = true; continue; }
    if (!arg.startsWith("-")) { positional.push(arg); continue; }
    const split = arg.indexOf("=");
    const flag = split === -1 ? arg : arg.slice(0, split);
    if (!["--set", "--project", "--expect", "--request-id", "--timeout"].includes(flag)) throw usage(`Unknown option ${flag}.`);
    const value = split === -1 ? args[++index] : arg.slice(split + 1);
    if (value === undefined || (split === -1 && value.startsWith("--"))) throw usage(`${flag} needs a value.`);
    if (flag === "--set") {
      const equals = value.indexOf("=");
      if (equals < 1) throw usage("--set needs <input>=<value>.");
      const name = value.slice(0, equals);
      if (name in set) throw usage(`--set ${name} is given twice.`);
      set[name] = value.slice(equals + 1);
      continue;
    }
    if (values.has(flag)) throw usage(`${flag} is given twice.`);
    if (!value.trim()) throw usage(`${flag} needs a value.`);
    values.set(flag, value.trim());
  }

  const allow = (action: string, flags: readonly string[]) => {
    const extra = [...values.keys(), ...(dryRun ? ["--dry-run"] : []), ...(Object.keys(set).length ? ["--set"] : [])]
      .find((flag) => !flags.includes(flag));
    if (extra) throw usage(`${extra} does not apply to scout play ${action}.`);
  };
  const [first, second] = positional;
  if (first === "status" || first === "wait") {
    if (positional.length !== 2) throw usage(`scout play ${first} needs one work id.`);
    allow(first, first === "wait" ? ["--timeout"] : []);
    if (first === "status") return { action: "status", workId: second! };
    const timeoutSeconds = Number(values.get("--timeout") ?? DEFAULT_WAIT_SECONDS);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) throw usage("--timeout needs a number of seconds.");
    return { action: "wait", workId: second!, timeoutSeconds };
  }
  if (positional.length !== 1) throw usage(positional.length ? "scout play takes one file." : "scout play needs a file.");
  allow("<file.md>", ["--set", "--project", "--expect", "--request-id", "--dry-run"]);
  const project = values.get("--project");
  const expect = values.get("--expect");
  const requestId = values.get("--request-id");
  if (expect && !/^[0-9a-f]{64}$/iu.test(expect)) throw usage("--expect needs the full 64-character preview hash.");
  return {
    action: "run",
    file: first!,
    set,
    dryRun,
    ...(project ? { project } : {}),
    ...(expect ? { expect } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}

/** The same run, pinned to this preview. */
function runCommandFor(options: Extract<PlayCommandOptions, { action: "run" }>, preview: PlayPreview): string {
  return [
    "scout", "play", preview.play.path,
    ...Object.entries(options.set).flatMap(([name, value]) => {
      const file = preview.inputs.find((input) => input.name === name)?.file;
      return ["--set", `${name}=${file?.path ?? value}`];
    }),
    "--project", preview.project,
    ...(options.requestId ? ["--request-id", options.requestId] : []),
    "--expect", preview.previewSha256,
  ].map(shellQuote).join(" ");
}

function indent(text: string): string {
  return text.split("\n").map((line) => (line ? `  ${line}` : "")).join("\n");
}

export function renderPlayPreview(preview: PlayPreview, command: string): string {
  const lines = [
    `Play ${preview.play.name}${preview.play.description ? `: ${preview.play.description}` : ""}`,
    `  file     ${preview.play.path}`,
    `  sha256   ${preview.play.sha256}`,
  ];
  if (preview.role) lines.push(`  role     ${preview.role.name} (${preview.role.path})`, `  sha256   ${preview.role.sha256}`);
  for (const input of preview.inputs) {
    lines.push(input.file
      ? `  input    ${input.name} = ${input.file.path} (${input.file.bytes} bytes, sha256 ${input.file.sha256.slice(0, 12)}…)`
      : `  input    ${input.name} = ${input.value.replace(/\s+/gu, " ").slice(0, 100)}${input.origin === "default" ? " (default)" : ""}`);
  }
  lines.push(`  project  ${preview.project}`, "", "Participants (all required, separate sessions)");
  for (const participant of preview.participants) {
    const { attribution, continuity } = participant;
    const reach = continuity.requested === "continue"
      ? `continues session ${attribution.session ?? "unknown"}` : "starts a fresh session";
    lines.push(`  ${participant.available ? "ready      " : "unavailable"}  ${participant.label}: ${reach} (${participant.reference})`);
    lines.push(`               ${attribution.harness ?? "harness unknown"} · ${attribution.model ?? "model unknown"} · ${attribution.billing === "unknown" ? "billing not known yet" : attribution.billing} · ${attribution.host ?? "host unknown"}`);
    if (participant.reason) lines.push(`               ${participant.reason}`);
  }
  lines.push("", `Brief (every participant receives exactly this, sha256 ${preview.brief.sha256})`, "", indent(preview.brief.text), "");
  for (const warning of preview.warnings) lines.push(`Warning: ${warning}`);
  lines.push(`Preview hash ${preview.previewSha256}`, "Nothing was sent.");
  lines.push(...(preview.runnable ? ["", "To run exactly this:", `  ${command}`] : ["This play cannot run until every participant is ready."]));
  return lines.join("\n");
}

export function renderPlayRun(result: PlayRunResult): string {
  return [
    result.accepted ? `Play ${result.name} is running: ${result.workId}` : `Play ${result.name} is incomplete: ${result.workId}`,
    ...result.participants.map((participant) => participant.flightId
      ? `  ${participant.label}: sent, flight ${participant.flightId}`
      : `  ${participant.label}: ${participant.state === "unconfirmed" ? "unconfirmed." : "not sent."} ${participant.detail ?? ""}`.trimEnd()),
    `Brief sha256 ${result.briefSha256}, the same for each participant.`,
    ...result.warnings.map((warning) => `Warning: ${warning}`),
    `Follow: scout play wait ${result.workId}`,
  ].join("\n");
}

export function renderPlayStatus(status: PlayStatus): string {
  const lines = [`Play ${status.name} is ${status.outcome}: ${status.summary} (${status.workId})`];
  if (status.outcome === "incomplete") lines.push("Every participant is required, so this is not a finished result.");
  for (const participant of status.participants) {
    const facts = [participant.model ?? participant.harness, participant.session && `session ${participant.session}`, participant.flightId && `flight ${participant.flightId}`].filter(Boolean);
    lines.push("", `${participant.label}: ${participant.state.replace("_", " ")}${facts.length ? ` (${facts.join(" · ")})` : ""}`);
    if (participant.detail) lines.push(indent(participant.detail));
    if (participant.answer) lines.push("", indent(participant.answer));
  }
  for (const name of status.changedInputs) lines.push("", `Note: the file for input ${name} changed or is gone since this run.`);
  if (status.outcome === "running") lines.push("", `Follow: scout play wait ${status.workId}`);
  return lines.join("\n");
}

export interface PlayCommandDeps {
  runtime?: PlayRuntime;
}

export async function runPlayCommand(context: ScoutCommandContext, args: string[], deps: PlayCommandDeps = {}): Promise<void> {
  const options = parsePlayCommandArgs(args);
  if (!options) { context.output.writeText(PLAY_COMMAND_HELP); return; }
  try {
    await execute(context, options, deps);
  } catch (error) {
    if (error instanceof PlayError) throw new ScoutCliError(error.message);
    throw error;
  }
}

async function execute(context: ScoutCommandContext, options: PlayCommandOptions, deps: PlayCommandDeps): Promise<void> {
  const currentDirectory = defaultScoutContextDirectory(context);
  const runtime = deps.runtime ?? createPlayRuntime(resolveScoutBrokerUrl(), () => context.stderr("runtime did not answer; retrying the same request"));
  const senderId = await resolveScoutSenderId(resolveHumanAskSenderName(undefined, context.env), currentDirectory, context.env);

  if (options.action !== "run") {
    const read = () => readPlayStatus(options.workId, runtime, { actorId: senderId, onWarning: (message) => context.stderr(message) });
    let status = await read();
    if (options.action === "wait" && status.outcome === "running") {
      const waiting = status.participants.filter((participant) => participant.state === "running" && participant.flightId);
      await Promise.all(waiting.map((participant) => runtime.wait(participant.flightId!, participant.invocationId, options.timeoutSeconds)));
      status = await read();
    }
    context.output.writeValue(status, renderPlayStatus);
    if (status.outcome === "incomplete" || (options.action === "wait" && status.outcome === "running")) process.exitCode = 1;
    return;
  }

  const callerSessionId = claimedSessionId(context.env);
  const prepared = await preparePlay({
    playPath: resolve(currentDirectory, options.file),
    cwd: currentDirectory,
    project: resolve(currentDirectory, options.project ?? "."),
    set: options.set,
    ...(callerSessionId ? { callerSessionId } : {}),
  }, runtime);
  if (options.expect) assertExpectedPreview(prepared.preview, options.expect);
  if (options.dryRun) {
    context.output.writeValue(prepared.preview, (preview) => renderPlayPreview(preview, runCommandFor(options, preview)));
    if (!prepared.preview.runnable) process.exitCode = 1;
    return;
  }

  const requesterSessionId = resolveExplicitSessionId(context.env);
  const replyToSessionHarness = claimedSessionHarness(callerSessionId, context.env);
  for (const warning of prepared.preview.warnings) context.stderr(`Warning: ${warning}`);
  const result = await runPlay(prepared, runtime, {
    sender: {
      senderId,
      currentDirectory,
      ...(requesterSessionId ? { requesterSessionId } : {}),
      ...(callerSessionId ? { replyToSessionId: callerSessionId } : {}),
      ...(replyToSessionHarness ? { replyToSessionHarness } : {}),
    },
    ...(options.requestId ? { requestId: options.requestId } : {}),
  });
  context.stderr(`request ${result.requestId} (reuse with --request-id to retry without sending twice)`);
  context.output.writeValue(result, renderPlayRun);
  if (!result.accepted) process.exitCode = 1;
}
