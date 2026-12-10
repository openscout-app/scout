import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  compileWorkLifecycle,
  hashWorkLifecycle,
  validateWorkLifecycle,
  workLifecycleToXState,
  type WorkLifecycle,
  type WorkLifecycleSummary,
} from "@openscout/protocol";
import {
  WorkLifecycleError,
  WorkLifecycleRegistry,
  workLifecycleDirectory,
  type BrokerWorkSweepDetail,
  type BrokerWorkSweepListItem,
  type StartBrokerSweepRequest,
  type WorkEvidenceKind,
  type WorkRunState,
} from "@openscout/runtime";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl, resolveOpenScoutSupportPaths } from "@openscout/runtime/config";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export const WORK_COMMAND_HELP = [
  "Usage:",
  "  scout work lifecycle <list|put> [options]",
  "  scout work sweep <list|status|start|approve|revision> [options]",
  "",
  "Manage declarative work lifecycles and design sweeps.",
  "",
  "Lifecycle subcommands:",
  "  lifecycle list [--local] [--json]",
  "      List built-in and saved work lifecycles with versions and hashes.",
  "  lifecycle put <file.json> [--dry-run] [--local] [--json]",
  "      Validate, hash, and install a versioned work lifecycle document.",
  "",
  "Sweep subcommands:",
  "  sweep list [--connection <id>] [--state <state>] [--json]",
  "      List pinned design sweeps tracked by the local runtime.",
  "  sweep status <runId> [--json]",
  "      Inspect one sweep's pages, rounds, evidence, steps, and active leases.",
  "  sweep start --rep <route> [--pages <r1,r2,...>] --brief <text> [options]",
  "      Start a calibration-gated design sweep on the runtime.",
  "      Options: --run-id <id> --connection <id> --channel <name> --repo <path>",
  "               --base-sha <sha> --role <role> --lead <id> --dry-run --json",
  "  sweep approve <runId> --page <route> --round <n> --proof <sha256> [options]",
  "      Approve a page round (CAS-checked against the proof digest).",
  "      Options: --proof-kind <kind> --direction <summary> --note <text> --by <actor>",
  "  sweep revision <runId> --page <route> --round <n> --proof <sha256> [options]",
  "      Request a revision on a page round (CAS-checked against the proof digest).",
  "      Options: --proof-kind <kind> --note <text> --by <actor>",
].join("\n");

export interface ParsedWorkLifecycleListCommand {
  action: "list";
  local: boolean;
}

export interface ParsedWorkLifecyclePutCommand {
  action: "put";
  filePath: string;
  dryRun: boolean;
  local: boolean;
}

export interface ParsedWorkSweepListCommand {
  action: "sweep_list";
  connectionId?: string;
  state?: WorkRunState;
}

export interface ParsedWorkSweepStatusCommand {
  action: "sweep_status";
  runId: string;
}

export interface ParsedWorkSweepStartCommand {
  action: "sweep_start";
  runId?: string;
  connectionId?: string;
  channel?: string;
  repoRoot?: string;
  baseSha?: string;
  brief: string;
  representativePage: string;
  pages: string[];
  role?: string;
  lead?: string;
  dryRun: boolean;
}

export interface ParsedWorkSweepDecisionCommand {
  action: "sweep_approve" | "sweep_revision";
  runId: string;
  pageKey: string;
  round: number;
  proofKind: WorkEvidenceKind;
  expectedProofSha256: string;
  directionSummary?: string;
  note?: string;
  decidedBy?: string;
}

export type ParsedWorkCommand =
  | ParsedWorkLifecycleListCommand
  | ParsedWorkLifecyclePutCommand
  | ParsedWorkSweepListCommand
  | ParsedWorkSweepStatusCommand
  | ParsedWorkSweepStartCommand
  | ParsedWorkSweepDecisionCommand;

const VALID_RUN_STATES = new Set<WorkRunState>(["active", "paused", "completed", "cancelled"]);
const VALID_PROOF_KINDS = new Set<WorkEvidenceKind>([
  "screenshot",
  "before_screenshot",
  "after_screenshot",
  "diff",
  "test_report",
  "direction",
  "verification",
  "check_report",
  "approval",
]);

function readFlagValue(args: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const raw = args[index] ?? "";
  const eq = raw.indexOf("=");
  if (eq !== -1) {
    const value = raw.slice(eq + 1);
    if (!value) throw new ScoutCliError(`Missing value for ${flag}.\n\n${WORK_COMMAND_HELP}`);
    return { value, nextIndex: index };
  }
  const next = args[index + 1];
  if (!next || next.startsWith("-")) {
    throw new ScoutCliError(`Missing value for ${flag}.\n\n${WORK_COMMAND_HELP}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseSweepCommandArgs(subcommand: string | undefined, rest: string[]): ParsedWorkCommand | null {
  if (!subcommand || subcommand === "help") {
    return null;
  }

  if (subcommand === "list" || subcommand === "ls") {
    let connectionId: string | undefined;
    let state: WorkRunState | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === "--json") continue;
      if (arg === "--connection" || arg.startsWith("--connection=")) {
        const read = readFlagValue(rest, i, "--connection");
        connectionId = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--state" || arg.startsWith("--state=")) {
        const read = readFlagValue(rest, i, "--state");
        const candidate = read.value.trim() as WorkRunState;
        if (!VALID_RUN_STATES.has(candidate)) {
          throw new ScoutCliError(`Invalid --state value "${candidate}". Expected active, paused, completed, failed, or cancelled.`);
        }
        state = candidate;
        i = read.nextIndex;
      } else {
        throw new ScoutCliError(`Unknown argument for scout work sweep list: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
    }
    return { action: "sweep_list", connectionId, state };
  }

  if (subcommand === "status" || subcommand === "show" || subcommand === "get") {
    const positional: string[] = [];
    for (const arg of rest) {
      if (arg === "--json") continue;
      if (arg.startsWith("-")) {
        throw new ScoutCliError(`Unknown flag for scout work sweep ${subcommand}: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
      positional.push(arg);
    }
    if (positional.length !== 1 || !positional[0]?.trim()) {
      throw new ScoutCliError(`scout work sweep ${subcommand} requires one <runId>.\n\n${WORK_COMMAND_HELP}`);
    }
    return { action: "sweep_status", runId: positional[0].trim() };
  }

  if (subcommand === "start") {
    let runId: string | undefined;
    let connectionId: string | undefined;
    let channel: string | undefined;
    let repoRoot: string | undefined;
    let baseSha: string | undefined;
    let brief: string | undefined;
    let representativePage: string | undefined;
    const rawPages: string[] = [];
    let role: string | undefined;
    let lead: string | undefined;
    let dryRun = false;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === "--json") continue;
      if (arg === "--dry-run") {
        dryRun = true;
      } else if (arg === "--run-id" || arg.startsWith("--run-id=")) {
        const read = readFlagValue(rest, i, "--run-id");
        runId = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--connection" || arg.startsWith("--connection=")) {
        const read = readFlagValue(rest, i, "--connection");
        connectionId = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--channel" || arg.startsWith("--channel=")) {
        const read = readFlagValue(rest, i, "--channel");
        channel = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--repo" || arg.startsWith("--repo=")) {
        const read = readFlagValue(rest, i, "--repo");
        repoRoot = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--base-sha" || arg.startsWith("--base-sha=")) {
        const read = readFlagValue(rest, i, "--base-sha");
        baseSha = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--brief" || arg.startsWith("--brief=")) {
        const read = readFlagValue(rest, i, "--brief");
        brief = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--rep" || arg.startsWith("--rep=")) {
        const read = readFlagValue(rest, i, "--rep");
        representativePage = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--pages" || arg.startsWith("--pages=")) {
        const read = readFlagValue(rest, i, "--pages");
        for (const entry of read.value.split(",")) {
          const trimmed = entry.trim();
          if (trimmed) rawPages.push(trimmed);
        }
        i = read.nextIndex;
      } else if (arg === "--role" || arg.startsWith("--role=")) {
        const read = readFlagValue(rest, i, "--role");
        role = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--lead" || arg.startsWith("--lead=")) {
        const read = readFlagValue(rest, i, "--lead");
        lead = read.value.trim();
        i = read.nextIndex;
      } else {
        throw new ScoutCliError(`Unknown argument for scout work sweep start: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
    }

    if (!representativePage) {
      throw new ScoutCliError(`scout work sweep start requires --rep <route>.\n\n${WORK_COMMAND_HELP}`);
    }
    if (!brief) {
      throw new ScoutCliError(`scout work sweep start requires --brief <text>.\n\n${WORK_COMMAND_HELP}`);
    }

    const pages = rawPages.length > 0 ? Array.from(new Set(rawPages)) : [representativePage];
    if (!pages.includes(representativePage)) {
      pages.unshift(representativePage);
    }

    return {
      action: "sweep_start",
      runId,
      connectionId,
      channel,
      repoRoot,
      baseSha,
      brief,
      representativePage,
      pages,
      role,
      lead,
      dryRun,
    };
  }

  if (subcommand === "approve" || subcommand === "revision") {
    let runId: string | undefined;
    let pageKey: string | undefined;
    let round: number | undefined;
    let proofKind: WorkEvidenceKind = "after_screenshot";
    let expectedProofSha256: string | undefined;
    let directionSummary: string | undefined;
    let note: string | undefined;
    let decidedBy: string | undefined;

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === "--json") continue;
      if (arg === "--page" || arg.startsWith("--page=")) {
        const read = readFlagValue(rest, i, "--page");
        pageKey = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--round" || arg.startsWith("--round=")) {
        const read = readFlagValue(rest, i, "--round");
        const parsedRound = Number.parseInt(read.value.trim(), 10);
        if (!Number.isInteger(parsedRound) || parsedRound < 1) {
          throw new ScoutCliError(`--round must be a positive integer, got "${read.value}".`);
        }
        round = parsedRound;
        i = read.nextIndex;
      } else if (arg === "--proof" || arg.startsWith("--proof=")) {
        const read = readFlagValue(rest, i, "--proof");
        expectedProofSha256 = read.value.trim().toLowerCase();
        i = read.nextIndex;
      } else if (arg === "--proof-kind" || arg.startsWith("--proof-kind=")) {
        const read = readFlagValue(rest, i, "--proof-kind");
        const candidate = read.value.trim() as WorkEvidenceKind;
        if (!VALID_PROOF_KINDS.has(candidate)) {
          throw new ScoutCliError(`Invalid --proof-kind "${candidate}".`);
        }
        proofKind = candidate;
        i = read.nextIndex;
      } else if ((arg === "--direction" || arg.startsWith("--direction=")) && subcommand === "approve") {
        const read = readFlagValue(rest, i, "--direction");
        directionSummary = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--note" || arg.startsWith("--note=")) {
        const read = readFlagValue(rest, i, "--note");
        note = read.value.trim();
        i = read.nextIndex;
      } else if (arg === "--by" || arg.startsWith("--by=")) {
        const read = readFlagValue(rest, i, "--by");
        decidedBy = read.value.trim();
        i = read.nextIndex;
      } else if (arg.startsWith("-")) {
        throw new ScoutCliError(`Unknown flag for scout work sweep ${subcommand}: ${arg}\n\n${WORK_COMMAND_HELP}`);
      } else if (!runId) {
        runId = arg.trim();
      } else {
        throw new ScoutCliError(`Unexpected argument for scout work sweep ${subcommand}: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
    }

    if (!runId) {
      throw new ScoutCliError(`scout work sweep ${subcommand} requires <runId>.\n\n${WORK_COMMAND_HELP}`);
    }
    if (!pageKey) {
      throw new ScoutCliError(`scout work sweep ${subcommand} requires --page <route>.\n\n${WORK_COMMAND_HELP}`);
    }
    if (round === undefined) {
      throw new ScoutCliError(`scout work sweep ${subcommand} requires --round <n>.\n\n${WORK_COMMAND_HELP}`);
    }
    if (!expectedProofSha256) {
      throw new ScoutCliError(`scout work sweep ${subcommand} requires --proof <sha256>.\n\n${WORK_COMMAND_HELP}`);
    }

    return {
      action: subcommand === "approve" ? "sweep_approve" : "sweep_revision",
      runId,
      pageKey,
      round,
      proofKind,
      expectedProofSha256,
      directionSummary,
      note,
      decidedBy,
    };
  }

  throw new ScoutCliError(`Unknown work sweep subcommand: ${subcommand}\n\n${WORK_COMMAND_HELP}`);
}

export function parseWorkCommandArgs(args: string[]): ParsedWorkCommand | null {
  if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    return null;
  }
  const [group, subcommand, ...rest] = args;
  if (group === "sweep") {
    return parseSweepCommandArgs(subcommand, rest);
  }
  if (group !== "lifecycle") {
    throw new ScoutCliError(`Unknown work subcommand: ${group}\n\n${WORK_COMMAND_HELP}`);
  }
  if (!subcommand || subcommand === "help") {
    return null;
  }

  let dryRun = false;
  let local = false;
  const positional: string[] = [];

  for (const arg of rest) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--local") {
      local = true;
    } else if (arg === "--json") {
      // Handled globally by ScoutCommandContext output mode.
    } else if (arg.startsWith("-")) {
      throw new ScoutCliError(`Unknown flag for scout work lifecycle ${subcommand}: ${arg}\n\n${WORK_COMMAND_HELP}`);
    } else {
      positional.push(arg);
    }
  }

  if (subcommand === "list" || subcommand === "ls") {
    if (dryRun || positional.length > 0) {
      throw new ScoutCliError(`Unexpected arguments for scout work lifecycle list.\n\n${WORK_COMMAND_HELP}`);
    }
    return { action: "list", local };
  }

  if (subcommand === "put") {
    if (positional.length !== 1 || !positional[0]?.trim()) {
      throw new ScoutCliError(`scout work lifecycle put requires one <file.json> path.\n\n${WORK_COMMAND_HELP}`);
    }
    return {
      action: "put",
      filePath: positional[0].trim(),
      dryRun,
      local,
    };
  }

  throw new ScoutCliError(`Unknown work lifecycle subcommand: ${subcommand}\n\n${WORK_COMMAND_HELP}`);
}

function countShadowRules(doc: WorkLifecycle): number {
  let count = 0;
  for (const station of doc.stations) {
    for (const rule of station.rules ?? []) {
      if (rule.shadow) count += 1;
    }
  }
  for (const transition of doc.transitions) {
    for (const rule of transition.rules ?? []) {
      if (rule.shadow) count += 1;
    }
  }
  return count;
}

function isRuntimeUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: string; cause?: { code?: string } } | null)?.code
    ?? (error as { cause?: { code?: string } } | null)?.cause?.code;
  if (code === "ECONNREFUSED" || code === "ENOENT" || code === "ECONNRESET" || code === "ConnectionRefused") {
    return true;
  }
  return /ECONNREFUSED|Unable to connect|ConnectionRefused|fetch failed|ENOENT/i.test(message);
}

function localRegistry(context: ScoutCommandContext): { directory: string; registry: WorkLifecycleRegistry } {
  const explicitControlHome = context.env.OPENSCOUT_CONTROL_HOME?.trim();
  const explicitSupportDir = context.env.OPENSCOUT_SUPPORT_DIRECTORY?.trim();
  const controlHome = explicitControlHome
    || (explicitSupportDir ? join(explicitSupportDir, "control-plane") : resolveOpenScoutSupportPaths().controlHome);
  const directory = workLifecycleDirectory(controlHome);
  return { directory, registry: new WorkLifecycleRegistry(directory) };
}

function formatLifecycleTable(lifecycles: WorkLifecycleSummary[]): string {
  if (!lifecycles.length) return "No work lifecycles registered.";
  const lines = [
    "ID                   VER  SOURCE    STATIONS  MAX_ROUNDS  HASH",
    ...lifecycles.map((entry) => {
      const id = entry.lifecycle.id.padEnd(20);
      const version = `v${entry.lifecycle.version}`.padEnd(4);
      const source = (entry.builtIn ? "built-in" : "saved").padEnd(9);
      const stations = String(entry.lifecycle.stations.length).padEnd(9);
      const maxRounds = String(entry.lifecycle.maxRounds ?? "-").padEnd(11);
      return `${id} ${version} ${source} ${stations} ${maxRounds} ${entry.hash.slice(0, 12)}`;
    }),
  ];
  return lines.join("\n");
}

function formatSweepTable(sweeps: BrokerWorkSweepListItem[]): string {
  if (!sweeps.length) return "No design sweeps recorded.";
  const lines = [
    "RUN_ID               STATE      REP_PAGE        PAGES  CALIBRATION  LEASES  EVIDENCE",
    ...sweeps.map((item) => {
      const id = item.run.id.padEnd(20);
      const state = item.run.state.padEnd(10);
      const rep = item.params.representativePage.padEnd(15);
      const pages = String(item.params.pages.length).padEnd(6);
      const cal = (item.calibrationOpen ? "open" : "gated").padEnd(12);
      const leases = String(item.activeLeasesCount).padEnd(7);
      return `${id} ${state} ${rep} ${pages} ${cal} ${leases} ${item.evidenceCount}`;
    }),
  ];
  return lines.join("\n");
}

function formatSweepDetail(detail: BrokerWorkSweepDetail): string {
  const lines = [
    `Sweep ${detail.run.id} (${detail.run.state})`,
    `  lifecycle: ${detail.run.lifecycleId} v${detail.run.lifecycleVersion} [${detail.run.lifecycleHash.slice(0, 12)}]`,
    `  board: ${detail.run.connectionId ?? "local"} / #${detail.params.channel}  rep: ${detail.params.representativePage}  calibration: ${detail.calibrationOpen ? "open" : "gated"}`,
    `  brief (${detail.run.briefRev}): ${detail.params.brief}`,
    `  pages (${detail.params.pages.length}):`,
  ];
  for (const page of detail.params.pages) {
    const round = detail.params.pageRounds[page.pageKey] ?? 1;
    const isRep = page.pageKey === detail.params.representativePage ? " [rep]" : "";
    const latestProof = detail.evidence
      .filter((ev) => ev.workId === page.workId && !ev.supersededBy && ev.kind === "after_screenshot")
      .sort((a, b) => b.round - a.round)[0];
    const proofLabel = latestProof ? ` proof=${latestProof.sha256.slice(0, 12)} (r${latestProof.round})` : "";
    lines.push(`    - ${page.pageKey}${isRep}  round=${round}  work=${page.workId}${proofLabel}`);
  }
  lines.push(`  steps: ${detail.steps.length}  evidence: ${detail.evidence.length}  active leases: ${detail.leases.length}`);
  return lines.join("\n");
}

function readLifecycleDocument(cwd: string, filePath: string): WorkLifecycle {
  const resolved = resolve(cwd, filePath);
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch (error) {
    throw new ScoutCliError(`Could not read ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ScoutCliError(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ScoutCliError(`Lifecycle file ${filePath} must contain a JSON object.`);
  }
  return parsed as WorkLifecycle;
}

export async function runWorkCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const parsed = parseWorkCommandArgs(args);
  if (!parsed) {
    context.output.writeText(WORK_COMMAND_HELP);
    return;
  }

  const brokerUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;

  if (parsed.action === "sweep_list") {
    const query = new URLSearchParams();
    if (parsed.connectionId) query.set("connectionId", parsed.connectionId);
    if (parsed.state) query.set("state", parsed.state);
    const path = query.size > 0 ? `/v1/work/sweeps?${query.toString()}` : "/v1/work/sweeps";
    const result = await requestScoutBrokerJson<{ sweeps: BrokerWorkSweepListItem[] }>(brokerUrl, path, {
      socketPath,
      signal: AbortSignal.timeout(5_000),
    });
    context.output.writeValue(result, () => formatSweepTable(result.sweeps));
    return;
  }

  if (parsed.action === "sweep_status") {
    const detail = await requestScoutBrokerJson<BrokerWorkSweepDetail>(
      brokerUrl,
      `/v1/work/sweeps/${encodeURIComponent(parsed.runId)}`,
      { socketPath, signal: AbortSignal.timeout(5_000) },
    );
    context.output.writeValue(detail, () => formatSweepDetail(detail));
    return;
  }

  if (parsed.action === "sweep_start") {
    const payload: StartBrokerSweepRequest = {
      ...(parsed.runId ? { runId: parsed.runId } : {}),
      ...(parsed.connectionId ? { connectionId: parsed.connectionId } : {}),
      ...(parsed.channel ? { channel: parsed.channel } : {}),
      repoRoot: parsed.repoRoot ?? context.cwd,
      ...(parsed.baseSha ? { baseSha: parsed.baseSha } : {}),
      brief: parsed.brief,
      representativePage: parsed.representativePage,
      pages: parsed.pages.map((pageKey) => ({ pageKey, route: pageKey })),
      ...(parsed.role ? { role: parsed.role } : {}),
      ...(parsed.lead ? { lead: parsed.lead } : {}),
    };

    if (parsed.dryRun) {
      context.output.writeValue(
        { dryRun: true, request: payload },
        () =>
          `Dry run: would start design sweep on ${payload.connectionId ?? "local"}/#${payload.channel ?? "design"} `
          + `rep=${payload.representativePage} (${payload.pages.length} page${payload.pages.length === 1 ? "" : "s"}).`,
      );
      return;
    }

    const started = await requestScoutBrokerJson<{
      run: BrokerWorkSweepDetail["run"];
      params: BrokerWorkSweepDetail["params"];
      representativeOutboxRow?: { clientId?: string } | null;
    }>(brokerUrl, "/v1/work/sweeps", {
      method: "POST",
      body: payload,
      socketPath,
      signal: AbortSignal.timeout(10_000),
    });
    const rawHost = context.env.OPENSCOUT_WEB_HOST?.trim() || "127.0.0.1";
    const host = rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost;
    const port = context.env.OPENSCOUT_WEB_PORT?.trim() || context.env.SCOUT_WEB_PORT?.trim() || "43120";
    const webOrigin = (
      context.env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim()
      || context.env.OPENSCOUT_WEB_URL?.trim()
      || context.env.SCOUT_WEB_URL?.trim()
      || `http://${host}:${port}`
    ).replace(/\/$/, "");
    const followUrl = `${webOrigin}/work/${encodeURIComponent(started.run.rootWorkId)}`;
    const enriched = {
      ...started,
      workId: started.run.rootWorkId,
      isSwarm: true,
      followUrl,
      links: { follow: followUrl, work: followUrl },
    };
    context.output.writeValue(
      enriched,
      () =>
        `Started sweep ${started.run.id} (rep=${started.params.representativePage}, `
        + `${started.params.pages.length} pages${started.representativeOutboxRow?.clientId ? `, queued ${started.representativeOutboxRow.clientId}` : ""}).\n`
        + `Follow: ${followUrl}`,
    );
    return;
  }

  if (parsed.action === "sweep_approve" || parsed.action === "sweep_revision") {
    const endpoint = parsed.action === "sweep_approve" ? "approve" : "revision";
    const body = parsed.action === "sweep_approve"
      ? {
        pageKey: parsed.pageKey,
        round: parsed.round,
        proofKind: parsed.proofKind,
        expectedProofSha256: parsed.expectedProofSha256,
        ...(parsed.directionSummary ? { directionSummary: parsed.directionSummary } : {}),
        ...(parsed.note ? { note: parsed.note } : {}),
        ...(parsed.decidedBy ? { decidedBy: parsed.decidedBy } : {}),
      }
      : {
        pageKey: parsed.pageKey,
        round: parsed.round,
        proofKind: parsed.proofKind,
        expectedProofSha256: parsed.expectedProofSha256,
        ...(parsed.note ? { note: parsed.note } : {}),
        ...(parsed.decidedBy ? { decidedBy: parsed.decidedBy } : {}),
      };

    type SweepDecisionOutcome = {
      status: string;
      reason?: string;
      nextRound?: number;
      maxRounds?: number;
      calibrationOpened?: boolean;
      siblingOutboxRow?: { clientId?: string } | null;
    };
    const isSweepDecisionOutcome = (candidate: unknown): candidate is SweepDecisionOutcome =>
      Boolean(
        candidate
        && typeof candidate === "object"
        && "status" in candidate
        && (candidate.status === "stale" || candidate.status === "max_rounds_exceeded"),
      );

    const outcome = await requestScoutBrokerJson<SweepDecisionOutcome>(
      brokerUrl,
      `/v1/work/sweeps/${encodeURIComponent(parsed.runId)}/${endpoint}`,
      {
        method: "POST",
        body,
        socketPath,
        signal: AbortSignal.timeout(10_000),
        acceptErrorJson: isSweepDecisionOutcome,
      },
    );

    if (outcome.status === "stale") {
      throw new ScoutCliError(`Stale sweep decision rejected: ${outcome.reason ?? "evidence or round has moved on."}`);
    }
    if (outcome.status === "max_rounds_exceeded") {
      throw new ScoutCliError(
        `Revision rejected: ${outcome.reason ?? `max rounds (${outcome.maxRounds ?? "?"}) reached`}.`,
      );
    }

    context.output.writeValue(outcome, () => {
      if (parsed.action === "sweep_approve") {
        const fanout = outcome.calibrationOpened
          ? " Calibration gate opened — sibling pages unlocked."
          : "";
        return `Approved ${parsed.runId} ${parsed.pageKey} round ${parsed.round}.${fanout}`;
      }
      return `Requested revision for ${parsed.runId} ${parsed.pageKey} -> round ${outcome.nextRound ?? parsed.round + 1}.`;
    });
    return;
  }

  if (parsed.action === "list") {
    let lifecycles: WorkLifecycleSummary[];
    let source: "runtime" | "local" = "local";
    if (!parsed.local) {
      try {
        const remote = await requestScoutBrokerJson<{ lifecycles: WorkLifecycleSummary[] }>(
          brokerUrl,
          "/v1/work/lifecycles",
          { socketPath, signal: AbortSignal.timeout(5_000) },
        );
        lifecycles = remote.lifecycles;
        source = "runtime";
      } catch (error) {
        if (!isRuntimeUnavailableError(error)) {
          throw new ScoutCliError(error instanceof Error ? error.message : String(error));
        }
        lifecycles = localRegistry(context).registry.list();
      }
    } else {
      lifecycles = localRegistry(context).registry.list();
    }

    context.output.writeValue(
      { source, lifecycles },
      () => formatLifecycleTable(lifecycles),
    );
    return;
  }

  // `scout work lifecycle put <file.json> [--dry-run] [--local]`
  if (parsed.action !== "put") return;
  const doc = readLifecycleDocument(context.cwd, parsed.filePath);
  const errors = validateWorkLifecycle(doc);
  if (errors.length > 0) {
    throw new ScoutCliError(`Invalid work lifecycle:\n${errors.map((err) => `  - ${err}`).join("\n")}`);
  }
  const compiled = compileWorkLifecycle(doc);
  const hash = hashWorkLifecycle(doc);
  const shadowRules = countShadowRules(doc);

  if (parsed.dryRun) {
    const preview = {
      dryRun: true,
      valid: true,
      lifecycle: doc,
      hash,
      shadowRules,
      stations: doc.stations.length,
      transitions: doc.transitions.length,
      machine: workLifecycleToXState(compiled),
    };
    context.output.writeValue(
      preview,
      () =>
        `Valid work lifecycle (dry run): ${doc.id} v${doc.version} [${hash.slice(0, 12)}] `
        + `(${doc.stations.length} stations, ${doc.transitions.length} transitions, ${shadowRules} shadow rules)`,
    );
    return;
  }

  let saved: WorkLifecycleSummary;
  let source: "runtime" | "local" = "local";

  if (!parsed.local) {
    try {
      saved = await requestScoutBrokerJson<WorkLifecycleSummary>(
        brokerUrl,
        "/v1/work/lifecycles",
        {
          method: "POST",
          body: doc,
          socketPath,
          signal: AbortSignal.timeout(5_000),
        },
      );
      source = "runtime";
    } catch (error) {
      if (!isRuntimeUnavailableError(error)) {
        throw new ScoutCliError(error instanceof Error ? error.message : String(error));
      }
      try {
        saved = localRegistry(context).registry.save(doc);
      } catch (saveError) {
        if (saveError instanceof WorkLifecycleError) {
          throw new ScoutCliError(saveError.message);
        }
        throw saveError;
      }
    }
  } else {
    try {
      saved = localRegistry(context).registry.save(doc);
    } catch (saveError) {
      if (saveError instanceof WorkLifecycleError) {
        throw new ScoutCliError(saveError.message);
      }
      throw saveError;
    }
  }

  context.output.writeValue(
    { source, shadowRules, ...saved },
    () =>
      `Saved work lifecycle ${saved.lifecycle.id} v${saved.lifecycle.version} [${saved.hash.slice(0, 12)}] `
      + `via ${source} (${shadowRules} shadow rules).`,
  );
}
