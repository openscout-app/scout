import { formatWorkCoverage } from "../../lib/work-coverage.ts";
import { formatPlanMachines } from "../../lib/machine-context.ts";
import { applyWorkerRoutes, formatWorkerOutcome, workerRouteFormatter, workStartRefusal } from "../../lib/work-route.ts";
import { formatWorkUsage } from "../../lib/work-usage.ts";
import { readRunContract } from "../run-contract.ts";
import { requireRunContracts, requireWatchSetups, requireWorkCoverage } from "../../lib/core/broker/contract-capability.ts";
import { formatWatch, watchRequestFromFlags, type WatchFlags } from "../../lib/watch-flags.ts";
import { workEvidence, formatWorkEvidence } from "./work-evidence.ts";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  parseRunContractInput,
  SCOUT_INCLUDE_HEADER,
  WORK_PLAN_MODES,
  compileWorkLifecycle,
  hashWorkLifecycle,
  validateWorkLifecycle,
  workLifecycleToXState,
  type WorkCancelResponse,
  type WorkLifecycle,
  type WorkLifecycleSummary,
  type WorkPlanMode,
  type WorkPlanSpec,
  type WorkRunSummary,
  type WorkRunUsage,
  type WorkStartResponse,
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
import { resolveCommandSenderId } from "../../lib/core/broker/sender.ts";
import { runWorkRetryCommand } from "./work-retry.ts";

export const WORK_COMMAND_HELP = [
  "Usage:",
  "  scout work --swarm [options] \"<brief>\"",
  "  scout work start [options] \"<brief>\"",
  "  scout work --spec <plan.json> [--dry-run] [--json]",
  "  scout work list [--swarm] [--mode <mode>] [--state <state>] [--json]",
  "  scout work status <workId|runId> [--usage | --base <ref> [--deployed <ref>]] [--json]",
  "    --usage shows local turn receipts by participant, not whole sessions or an invoice.",
  "    With --base, check Scout-Work: <workId> commit trailers in the current repository.",
  "    --deployed identifies the deployed revision you observed. Only Git ancestry is verified.",
  "  scout work wait <workId|runId> [--timeout <sec>] [--json]",
  "  scout work cancel <workId|runId> [--reason <text>] [--json]",
  "  scout work retry <workId> [--attempt <number>]",
  "  scout work cutover [--status|--dry-run|--apply|--rollback] [--confirm] [--json]",
  "    Move work_item authority to the Spine. Read-only unless --confirm; see scout work cutover --help.",
  "  scout work approve|revision <runId> --page <route> --round <n> --proof <sha256> [options]",
  "  scout work lifecycle <list|put> [options]",
  "  scout work sweep <list|status|start|approve|revision> [options]",
  "",
  "Run and manage multi-agent work (panel, relay, bakeoff, pool, sweep) and declarative lifecycles.",
  "",
  "Start options (`scout work --swarm ...` or `scout work start ...`):",
  "  --swarm                         Run as a multi-agent swarm (auto-picks crew/ready runtimes if --workers omitted)",
  "  --mode <mode>                   Execution shape: panel (default), relay, bakeoff, pool, or sweep",
  "  --workers <w1,w2,...>           Comma-separated worker specs (roles, harnesses, profiles, models, RuntimeSpecs, @host)",
  "  --worker <spec>                 Add one worker spec (repeatable)",
  "  --route <n>=<spec>              Send worker n to another spec, leaving the rest of the plan as is (repeatable)",
  "  --synthesize <spec>             Fan-in synthesizer / bake-off judge target (e.g. opus, codex/gpt-6.2-astra)",
  "  --no-synthesize                 Disable automatic fan-in synthesis",
  "  --worktrees / --no-worktrees    Isolate each bake-off contender in its own git worktree (default on for bakeoff)",
  "  --items <a,b,c>                 Comma-separated items for --mode pool (also --item <text> repeatable, --items-file <path>)",
  "  --min-completed <n>             Minimum non-optional results (pool: all; panel/bakeoff: one)",
  "  --optional <n,n,...>            Optional item or worker numbers, starting at 1",
  "  --concurrency <n>               Max concurrent items in flight for --mode pool",
  "  --project <path>                Project root path (defaults to current directory; alias --repo)",
  "  --title <text>                  Optional concise title",
  "  --prompt-file <path>            Read brief from UTF-8 file (aliases --body-file, --brief <text>)",
  "  --run-contract <json|file>      Root integration contract (scout.run-contract/v1)",
  "  --spec <file.json>              Load declarative WorkPlanSpec JSON (CLI flags override file fields)",
  "  --rep <route>                   Representative route for --mode sweep",
  "  --pages <r1,r2,...>             Comma-separated routes for --mode sweep",
  "  --lifecycle <id>                Lifecycle preset id (e.g. design-sweep)",
  "  --watch <setup>                 Attach a watcher from crew.json (`watcher` is built in); it stops with the work",
  "  --watch-every <dur>             How often it looks, e.g. 30m, 1h, 1d",
  "  --watch-anchor <ref>            File, Studio or https ref to compare against (repeatable)",
  "  --watch-path <path>             Look only when something under this path lands (repeatable)",
  "  --request-id <id>               Idempotency key for safe retries",
  "  --dry-run                       Resolve workers and preview plan without dispatching",
  "  --json                          Output structured JSON",
  "",
  "Examples:",
  "  scout work --swarm \"Review auth middleware for race conditions\"",
  "  scout work --swarm --workers codex,claude,kimi --synthesize opus \"Review auth middleware\"",
  "  scout work --swarm --mode relay --workers architect,worker,reviewer \"Add byte-limit parser\"",
  "  scout work --swarm --mode bakeoff --workers codex,claude --synthesize opus \"Implement fast LRU cache\"",
  "  scout work --swarm --mode pool --workers codex --items a.ts,b.ts,c.ts --concurrency 2 \"Add unit tests\"",
  "  scout work --swarm --mode sweep --rep /home --pages /home,/work \"Tighten card spacing\"",
  "  scout work --swarm --watch watcher --watch-every 1h --watch-anchor STORY.md --dry-run --json \"Ship the new inbox\"",
  "  scout work --spec ./plan.json --dry-run --json",
  "  scout work --spec ./plan.json --route 2=codex/gpt-6.3-astra --dry-run",
  "  scout work list --swarm",
  "  scout work wait work-run-1234abcd --timeout 300",
  "  scout work retry work-1234abcd",
  "  scout work cancel work-run-1234abcd --reason \"Superseded\"",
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

export interface ParsedWorkStartCommand {
  action: "work_start";
  specFile?: string;
  brief?: string;
  briefFile?: string;
  title?: string;
  swarm: boolean;
  mode?: WorkPlanMode;
  workers: string[];
  routes?: string[];
  synthesize?: string | false;
  items: string[];
  itemsFile?: string;
  minCompleted?: number;
  optionalIndices?: number[];
  concurrency?: number;
  worktrees?: boolean;
  projectPath?: string;
  lifecycle?: string;
  representativePage?: string;
  pages: string[];
  channel?: string;
  connectionId?: string;
  baseSha?: string;
  role?: string;
  lead?: string;
  runId?: string;
  runContract?: string;
  watch?: WatchFlags;
  requestId?: string;
  dryRun: boolean;
}

export interface ParsedWorkRetryCommand {
  action: "work_retry";
  args: string[];
}

export interface ParsedWorkCutoverCommand {
  action: "work_cutover";
  args: string[];
}

export interface ParsedWorkRunsListCommand {
  action: "work_list";
  swarmOnly: boolean;
  mode?: WorkPlanMode;
  state?: WorkRunState | "partial" | "failed";
}

export interface ParsedWorkRunStatusCommand {
  action: "work_status";
  usage?: boolean;
  base?: string;
  deployed?: string;
  id: string;
}

export interface ParsedWorkRunWaitCommand {
  action: "work_wait";
  id: string;
  timeoutSeconds: number;
}

export interface ParsedWorkRunCancelCommand {
  action: "work_cancel";
  id: string;
  reason?: string;
}

export type ParsedWorkCommand =
  | ParsedWorkLifecycleListCommand
  | ParsedWorkLifecyclePutCommand
  | ParsedWorkSweepListCommand
  | ParsedWorkSweepStatusCommand
  | ParsedWorkSweepStartCommand
  | ParsedWorkSweepDecisionCommand
  | ParsedWorkStartCommand
  | ParsedWorkRunsListCommand
  | ParsedWorkRunStatusCommand
  | ParsedWorkRunWaitCommand
  | ParsedWorkRunCancelCommand
  | ParsedWorkRetryCommand
  | ParsedWorkCutoverCommand;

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

const VALID_WORK_MODES = new Set<WorkPlanMode>(WORK_PLAN_MODES);

function parseWorkStartArgs(args: string[]): ParsedWorkStartCommand {
  let specFile: string | undefined;
  let brief: string | undefined;
  let briefFile: string | undefined;
  let title: string | undefined;
  let swarm = false;
  let mode: WorkPlanMode | undefined;
  const workers: string[] = [];
  const routes: string[] = [];
  let synthesize: string | false | undefined;
  const items: string[] = [];
  let itemsFile: string | undefined;
  let minCompleted: number | undefined;
  const optionalIndices: number[] = [];
  let concurrency: number | undefined;
  let worktrees: boolean | undefined;
  let projectPath: string | undefined;
  let lifecycle: string | undefined;
  let representativePage: string | undefined;
  const pages: string[] = [];
  let channel: string | undefined;
  let connectionId: string | undefined;
  let baseSha: string | undefined;
  let role: string | undefined;
  let lead: string | undefined;
  let runId: string | undefined;
  let runContract: string | undefined;
  const watch: WatchFlags = { anchors: [], paths: [] };
  let requestId: string | undefined;
  let dryRun = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") continue;
    if (arg === "--swarm") {
      swarm = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--no-synthesize") {
      synthesize = false;
    } else if (arg === "--worktrees") {
      worktrees = true;
    } else if (arg === "--no-worktrees") {
      worktrees = false;
    } else if (arg === "--items" || arg.startsWith("--items=")) {
      const read = readFlagValue(args, i, "--items");
      for (const entry of read.value.split(",")) {
        const trimmed = entry.trim();
        if (trimmed) items.push(trimmed);
      }
      i = read.nextIndex;
    } else if (arg === "--item" || arg.startsWith("--item=")) {
      const read = readFlagValue(args, i, "--item");
      if (read.value.trim()) items.push(read.value.trim());
      i = read.nextIndex;
    } else if (arg === "--items-file" || arg.startsWith("--items-file=")) {
      const read = readFlagValue(args, i, "--items-file");
      itemsFile = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--optional" || arg.startsWith("--optional=")) {
      const read = readFlagValue(args, i, "--optional");
      for (const value of read.value.split(",")) {
        const n = Number(value);
        if (!Number.isSafeInteger(n) || n < 1) throw new ScoutCliError("--optional expects member numbers starting at 1.");
        optionalIndices.push(n - 1);
      }
      i = read.nextIndex;
    } else if (arg === "--min-completed" || arg.startsWith("--min-completed=")) {
      const read = readFlagValue(args, i, "--min-completed");
      minCompleted = Number(read.value);
      if (!Number.isSafeInteger(minCompleted) || minCompleted < 1) throw new ScoutCliError("--min-completed must be a positive integer.");
      i = read.nextIndex;
    } else if (arg === "--concurrency" || arg.startsWith("--concurrency=")) {
      const read = readFlagValue(args, i, "--concurrency");
      const parsedConcurrency = Number(read.value.trim());
      if (!Number.isSafeInteger(parsedConcurrency) || parsedConcurrency < 1) {
        throw new ScoutCliError("--concurrency must be a positive integer.");
      }
      concurrency = parsedConcurrency;
      i = read.nextIndex;
    } else if (arg === "--mode" || arg.startsWith("--mode=")) {
      const read = readFlagValue(args, i, "--mode");
      const candidate = read.value.trim().toLowerCase() as WorkPlanMode;
      if (!VALID_WORK_MODES.has(candidate)) {
        throw new ScoutCliError(`Invalid --mode "${candidate}". Expected one of: ${WORK_PLAN_MODES.join(", ")}.`);
      }
      mode = candidate;
      i = read.nextIndex;
    } else if (arg === "--workers" || arg.startsWith("--workers=")) {
      const read = readFlagValue(args, i, "--workers");
      for (const entry of read.value.split(",")) {
        const trimmed = entry.trim();
        if (trimmed) workers.push(trimmed);
      }
      i = read.nextIndex;
    } else if (arg === "--worker" || arg.startsWith("--worker=")) {
      const read = readFlagValue(args, i, "--worker");
      if (read.value.trim()) workers.push(read.value.trim());
      i = read.nextIndex;
    } else if (arg === "--route" || arg.startsWith("--route=")) {
      const read = readFlagValue(args, i, "--route");
      routes.push(read.value.trim());
      i = read.nextIndex;
    } else if (arg === "--synthesize" || arg.startsWith("--synthesize=")) {
      const read = readFlagValue(args, i, "--synthesize");
      synthesize = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--project" || arg.startsWith("--project=") || arg === "--repo" || arg.startsWith("--repo=")) {
      const read = readFlagValue(args, i, arg.startsWith("--repo") ? "--repo" : "--project");
      projectPath = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--title" || arg.startsWith("--title=")) {
      const read = readFlagValue(args, i, "--title");
      title = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--brief" || arg.startsWith("--brief=")) {
      const read = readFlagValue(args, i, "--brief");
      brief = read.value.trim();
      i = read.nextIndex;
    } else if (
      arg === "--prompt-file" || arg.startsWith("--prompt-file=")
      || arg === "--body-file" || arg.startsWith("--body-file=")
    ) {
      const read = readFlagValue(args, i, arg.startsWith("--body-file") ? "--body-file" : "--prompt-file");
      briefFile = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--spec" || arg.startsWith("--spec=")) {
      const read = readFlagValue(args, i, "--spec");
      specFile = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--lifecycle" || arg.startsWith("--lifecycle=")) {
      const read = readFlagValue(args, i, "--lifecycle");
      lifecycle = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--rep" || arg.startsWith("--rep=")) {
      const read = readFlagValue(args, i, "--rep");
      representativePage = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--pages" || arg.startsWith("--pages=")) {
      const read = readFlagValue(args, i, "--pages");
      for (const entry of read.value.split(",")) {
        const trimmed = entry.trim();
        if (trimmed) pages.push(trimmed);
      }
      i = read.nextIndex;
    } else if (arg === "--channel" || arg.startsWith("--channel=")) {
      const read = readFlagValue(args, i, "--channel");
      channel = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--connection" || arg.startsWith("--connection=")) {
      const read = readFlagValue(args, i, "--connection");
      connectionId = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--base-sha" || arg.startsWith("--base-sha=")) {
      const read = readFlagValue(args, i, "--base-sha");
      baseSha = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--role" || arg.startsWith("--role=")) {
      const read = readFlagValue(args, i, "--role");
      role = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--lead" || arg.startsWith("--lead=")) {
      const read = readFlagValue(args, i, "--lead");
      lead = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--run-id" || arg.startsWith("--run-id=")) {
      const read = readFlagValue(args, i, "--run-id");
      runId = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--run-contract" || arg.startsWith("--run-contract=")) {
      const read = readFlagValue(args, i, "--run-contract");
      runContract = read.value;
      i = read.nextIndex;
    } else if (arg === "--request-id" || arg.startsWith("--request-id=")) {
      const read = readFlagValue(args, i, "--request-id");
      requestId = read.value.trim();
      i = read.nextIndex;
    } else if (/^--watch(-every|-anchor|-path)?(=|$)/.test(arg)) {
      const flag = arg.split("=", 1)[0]!;
      const read = readFlagValue(args, i, flag);
      const value = read.value.trim();
      if (flag === "--watch") watch.setup = value;
      else if (flag === "--watch-every") watch.every = value;
      else (flag === "--watch-anchor" ? watch.anchors : watch.paths).push(value);
      i = read.nextIndex;
    } else if (arg.startsWith("-")) {
      throw new ScoutCliError(`Unknown flag for scout work start: ${arg}\n\n${WORK_COMMAND_HELP}`);
    } else {
      positional.push(arg);
    }
  }

  if (!brief && positional.length > 0) {
    brief = positional.join(" ").trim();
  } else if (brief && positional.length > 0) {
    throw new ScoutCliError(`Unexpected positional argument "${positional[0]}" alongside --brief.\n\n${WORK_COMMAND_HELP}`);
  }

  if (!brief && !briefFile && !specFile) {
    throw new ScoutCliError(`scout work start requires a brief ("..."), --prompt-file <path>, or --spec <plan.json>.\n\n${WORK_COMMAND_HELP}`);
  }

  return {
    action: "work_start",
    specFile,
    brief,
    briefFile,
    title,
    swarm,
    mode,
    workers,
    ...(routes.length ? { routes } : {}),
    synthesize,
    items,
    itemsFile,
    ...(optionalIndices.length ? { optionalIndices } : {}),
    minCompleted,
    concurrency,
    worktrees,
    projectPath,
    lifecycle,
    representativePage,
    pages,
    channel,
    connectionId,
    baseSha,
    role,
    lead,
    runId,
    requestId,
    runContract,
    ...(watch.setup || watch.every || watch.anchors.length || watch.paths.length ? { watch } : {}),
    dryRun,
  };
}

export function parseWorkCommandArgs(args: string[]): ParsedWorkCommand | null {
  // The cutover owns its help, so it is routed before the generic help check.
  if (args[0] === "cutover") {
    return { action: "work_cutover", args: args.slice(1) };
  }
  if (!args.length || args.includes("--help") || args.includes("-h") || args[0] === "help") {
    return null;
  }
  const [group, subcommand, ...rest] = args;
  if (group === "sweep") {
    return parseSweepCommandArgs(subcommand, rest);
  }
  if (group === "approve" || group === "revision") {
    return parseSweepCommandArgs(group, args.slice(1));
  }
  if (group === "start") {
    return parseWorkStartArgs(args.slice(1));
  }
  if (group === "retry") {
    return { action: "work_retry", args: args.slice(1) };
  }
  if (group === "list" || group === "ls") {
    let swarmOnly = false;
    let mode: WorkPlanMode | undefined;
    let state: ParsedWorkRunsListCommand["state"];
    const listArgs = args.slice(1);
    for (let i = 0; i < listArgs.length; i += 1) {
      const arg = listArgs[i]!;
      if (arg === "--json") continue;
      if (arg === "--swarm") {
        swarmOnly = true;
      } else if (arg === "--mode" || arg.startsWith("--mode=")) {
        const read = readFlagValue(listArgs, i, "--mode");
        const candidate = read.value.trim().toLowerCase() as WorkPlanMode;
        if (!VALID_WORK_MODES.has(candidate)) {
          throw new ScoutCliError(`Invalid --mode "${candidate}". Expected one of: ${WORK_PLAN_MODES.join(", ")}.`);
        }
        mode = candidate;
        i = read.nextIndex;
      } else if (arg === "--state" || arg.startsWith("--state=")) {
        const read = readFlagValue(listArgs, i, "--state");
        const candidate = read.value.trim() as NonNullable<ParsedWorkRunsListCommand["state"]>;
        if (candidate !== "partial" && candidate !== "failed" && !VALID_RUN_STATES.has(candidate)) {
          throw new ScoutCliError(`Invalid --state "${candidate}". Expected active, paused, completed, partial, failed, or cancelled.`);
        }
        state = candidate;
        i = read.nextIndex;
      } else {
        throw new ScoutCliError(`Unknown argument for scout work list: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
    }
    return { action: "work_list", swarmOnly, mode, state };
  }
  if (group === "status" || group === "show" || group === "get") {
    const positional: string[] = [];
    const refs: { base?: string; deployed?: string; usage?: boolean } = {};
    for (let i = 1; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "--usage") { refs.usage = true; continue; }
      if (arg === "--base" || arg === "--deployed") {
        const key = arg === "--base" ? "base" : "deployed";
        const ref = args[++i];
        if (refs[key] || !ref?.trim() || ref.startsWith("-")) throw new ScoutCliError(`Expected one revision for ${arg}.`);
        refs[key] = ref;
        continue;
      }
      if (arg === "--json") continue;
      if (arg.startsWith("-")) {
        throw new ScoutCliError(`Unknown flag for scout work ${group}: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
      positional.push(arg);
    }
    if (positional.length !== 1 || !positional[0]?.trim()) {
      throw new ScoutCliError(`scout work ${group} requires one <workId|runId>.\n\n${WORK_COMMAND_HELP}`);
    }
    if (refs.usage && refs.base) throw new ScoutCliError("--usage cannot be combined with --base");
    if (refs.deployed && !refs.base) throw new ScoutCliError("--deployed requires --base");
    return { action: "work_status", id: positional[0].trim(), ...refs };
  }
  if (group === "wait") {
    let id: string | undefined;
    let timeoutSeconds = 600;
    const waitArgs = args.slice(1);
    for (let i = 0; i < waitArgs.length; i += 1) {
      const arg = waitArgs[i]!;
      if (arg === "--json") continue;
      if (arg === "--timeout" || arg.startsWith("--timeout=")) {
        const read = readFlagValue(waitArgs, i, "--timeout");
        const parsedSec = Number(read.value.trim());
        if (!Number.isFinite(parsedSec) || parsedSec <= 0) {
          throw new ScoutCliError("--timeout must be a positive number of seconds.");
        }
        timeoutSeconds = parsedSec;
        i = read.nextIndex;
      } else if (arg.startsWith("-")) {
        throw new ScoutCliError(`Unknown flag for scout work wait: ${arg}\n\n${WORK_COMMAND_HELP}`);
      } else if (!id) {
        id = arg.trim();
      } else {
        throw new ScoutCliError(`Unexpected argument for scout work wait: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
    }
    if (!id) {
      throw new ScoutCliError(`scout work wait requires <workId|runId>.\n\n${WORK_COMMAND_HELP}`);
    }
    return { action: "work_wait", id, timeoutSeconds };
  }
  if (group === "cancel") {
    let id: string | undefined;
    let reason: string | undefined;
    const cancelArgs = args.slice(1);
    for (let i = 0; i < cancelArgs.length; i += 1) {
      const arg = cancelArgs[i]!;
      if (arg === "--json") continue;
      if (arg === "--reason" || arg.startsWith("--reason=")) {
        const read = readFlagValue(cancelArgs, i, "--reason");
        reason = read.value.trim();
        i = read.nextIndex;
      } else if (arg.startsWith("-")) {
        throw new ScoutCliError(`Unknown flag for scout work cancel: ${arg}\n\n${WORK_COMMAND_HELP}`);
      } else if (!id) {
        id = arg.trim();
      } else {
        throw new ScoutCliError(`Unexpected argument for scout work cancel: ${arg}\n\n${WORK_COMMAND_HELP}`);
      }
    }
    if (!id) {
      throw new ScoutCliError(`scout work cancel requires <workId|runId>.\n\n${WORK_COMMAND_HELP}`);
    }
    return { action: "work_cancel", id, reason };
  }
  // Implicit start when invoking `scout work --swarm "..."` or `scout work --spec ...`
  if (group!.startsWith("-")) {
    return parseWorkStartArgs(args);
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

function formatWorkStartReceipt(result: WorkStartResponse): string {
  const unit =
    result.mode === "relay"
      ? "stages"
      : result.mode === "sweep"
        ? "pages"
        : result.mode === "pool"
          ? "items"
          : result.mode === "bakeoff"
            ? "contenders"
            : "workers";
  const synthLabel = result.mode === "bakeoff" ? "judge" : "synthesizer";
  const poolSuffix = result.mode === "pool" && result.concurrency ? ` · cap ${result.concurrency}` : "";
  const wtSuffix = result.mode === "bakeoff" && result.worktrees ? " · isolated worktrees" : "";
  const modeLabel = result.synthesizer
    ? `${result.mode} · ${result.workers.length} ${unit} + ${synthLabel}${poolSuffix}${wtSuffix}`
    : `${result.mode} · ${result.workers.length} ${unit}${poolSuffix}${wtSuffix}`;
  const kindLabel = result.topology.isSwarm ? "swarm" : result.topology.kind;
  const lines: string[] = [
    `${result.dryRun ? "dry-run   " : "work      "}${result.workId}  (${kindLabel} · ${modeLabel} · ${result.state})`,
    `follow    ${result.followUrl}`,
    `project   ${result.projectPath}`,
    ...(result.coverage ? [formatWorkCoverage(result)] : []),
    ...(result.watch ? [formatWatch(result.watch)] : []),
  ];
  const routeLines = workerRouteFormatter();
  if (result.workers.length > 0) {
    lines.push("", unit);
    for (const worker of result.workers) {
      const target = worker.route ? null : [worker.harness, worker.model, worker.host ? `@${worker.host}` : null].filter(Boolean).join("/");
      const flight = worker.flightId ? `  ${worker.flightId}` : "";
      const branch = worker.branchName ? `  branch:${worker.branchName}` : "";
      const err = worker.error ? `  (${worker.error})` : "";
      lines.push(`  ${worker.index + 1}. ${worker.label}${target && target !== worker.label ? ` [${target}]` : ""}${branch}${flight}  ${worker.state}${err}`, ...routeLines(worker));
    }
  }
  if (result.synthesizer) {
    const s = result.synthesizer;
    const target = s.route ? null : [s.harness, s.model, s.host ? `@${s.host}` : null].filter(Boolean).join("/");
    const flight = s.flightId ? `  ${s.flightId}` : "";
    lines.push(`  -> ${s.label}${target && target !== s.label ? ` [${target}]` : ""}${flight}  ${s.state}`, ...routeLines(s));
  }
  if (result.warnings?.length) {
    lines.push("", ...result.warnings.map((warning) => `warning: ${warning}`));
  }
  const machines = formatPlanMachines(result.machines);
  if (machines.length > 0) lines.push("", "machines", ...machines.map((line) => `  ${line}`));
  if (result.dryRun && result.workers.some(({ route }) => route && (route.refusal || route.availability !== "verified"))) {
    lines.push("", "Change one worker with --route <n>=<worker>.");
  }
  if (!result.dryRun) {
    lines.push("", `next: scout work status ${result.workId} | scout wait ${result.workId}`);
  }
  return lines.join("\n");
}

function formatWorkRunsTable(runs: WorkRunSummary[]): string {
  if (runs.length === 0) return "No work runs recorded on this host.";
  const lines = ["WORK ID\tMODE\tSTATE\tMEMBERS\tTITLE"];
  for (const run of runs) {
    const memberSummary = run.coverage ? `${run.coverage.completed}/${run.coverage.total} (min ${run.coverage.minCompleted})` : `${run.topology.completedCount}/${run.topology.memberCount}`;
    lines.push(`${run.workId}\t${run.mode}\t${run.state}\t${memberSummary}\t${run.title}`);
  }
  return lines.join("\n");
}

function formatWorkRunDetail(run: WorkRunSummary): string {
  const lines: string[] = [
    `work      ${run.workId}  (${run.mode} · ${run.state})`,
    `run       ${run.runId}`,
    `follow    ${run.followUrl}`,
    `project   ${run.projectPath}`,
    `title     ${run.title}`,
    ...(run.coverage ? [formatWorkCoverage(run)] : []),
    ...(run.watch ? [formatWatch(run.watch)] : []),
    ...(run.pausedReason ? [`held      ${run.pausedReason}`] : []),
  ];
  if (run.workers.length > 0) {
    const unit =
      run.mode === "relay"
        ? "stages"
        : run.mode === "pool"
          ? "items"
          : run.mode === "bakeoff"
            ? "contenders"
            : "workers";
    lines.push("", unit);
    for (const worker of run.workers) {
      const flight = worker.flightId ? `  ${worker.flightId}` : "";
      const branch = worker.branchName ? `  branch:${worker.branchName}` : "";
      const note = worker.error ? ` — ${worker.error}` : worker.summary ? ` — ${worker.summary}` : "";
      lines.push(`  ${worker.index + 1}. ${worker.label}${branch}${flight}  ${worker.state}${note}`, ...formatWorkerOutcome(worker));
    }
  }
  if (run.synthesizer) {
    const s = run.synthesizer;
    const flight = s.flightId ? `  ${s.flightId}` : "";
    const note = s.error ? ` — ${s.error}` : s.summary ? ` — ${s.summary}` : "";
    lines.push(`  -> ${s.label}${flight}  ${s.state}${note}`, ...formatWorkerOutcome(s));
    if (s.output?.trim()) {
      lines.push("", "synthesis", s.output.trim());
    }
  }
  return lines.join("\n");
}

export async function waitForWorkRun(
  brokerUrl: string,
  id: string,
  options: { timeoutSeconds?: number; pollMs?: number; socketPath?: string; onUpdate?: (summary: WorkRunSummary) => void } = {},
): Promise<{ run: WorkRunSummary; timedOut: boolean }> {
  const timeoutMs = Math.max(1_000, Math.round((options.timeoutSeconds ?? 600) * 1_000));
  const pollMs = Math.max(100, options.pollMs ?? 1_000);
  const deadline = Date.now() + timeoutMs;
  let lastKey = "";

  while (true) {
    const run = await requestScoutBrokerJson<WorkRunSummary>(
      brokerUrl,
      `/v1/work/runs/${encodeURIComponent(id)}`,
      { socketPath: options.socketPath, signal: AbortSignal.timeout(5_000) },
    );
    const key = `${run.state}:${run.topology.completedCount}/${run.topology.memberCount}:${run.synthesizer?.state ?? ""}`;
    if (key !== lastKey) {
      lastKey = key;
      options.onUpdate?.(run);
    }
    if (run.state === "completed" || run.state === "partial" || run.state === "failed" || run.state === "cancelled") {
      return { run, timedOut: false };
    }
    if (Date.now() >= deadline) {
      return { run, timedOut: true };
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(pollMs, Math.max(50, deadline - Date.now()))));
  }
}

function readWorkPlanSpecFile(cwd: string, filePath: string): WorkPlanSpec {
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
    throw new ScoutCliError(`Spec file ${filePath} must contain a JSON object.`);
  }
  return parsed as WorkPlanSpec;
}

export async function runWorkCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const parsed = parseWorkCommandArgs(args);
  if (!parsed) {
    context.output.writeText(WORK_COMMAND_HELP);
    return;
  }

  const brokerUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;

  if (parsed.action === "work_retry") {
    await runWorkRetryCommand(context, parsed.args);
    return;
  }

  if (parsed.action === "work_cutover") {
    const { runWorkCutoverCommand } = await import("../work-cutover.ts");
    await runWorkCutoverCommand(context, parsed.args);
    return;
  }

  if (parsed.action === "work_start") {
    const baseSpec: Partial<WorkPlanSpec> = parsed.specFile
      ? readWorkPlanSpecFile(context.cwd, parsed.specFile)
      : {};
    let brief = parsed.brief ?? baseSpec.brief;
    if (parsed.briefFile) {
      const resolvedBriefPath = resolve(context.cwd, parsed.briefFile);
      try {
        brief = readFileSync(resolvedBriefPath, "utf8").trim();
      } catch (error) {
        throw new ScoutCliError(`Could not read ${parsed.briefFile}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!brief?.trim()) {
      throw new ScoutCliError(`Work plan requires a non-empty brief.\n\n${WORK_COMMAND_HELP}`);
    }

    const fileItems: string[] = [];
    if (parsed.itemsFile) {
      const resolvedItemsPath = resolve(context.cwd, parsed.itemsFile);
      try {
        for (const line of readFileSync(resolvedItemsPath, "utf8").split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith("#")) fileItems.push(trimmed);
        }
      } catch (error) {
        throw new ScoutCliError(`Could not read ${parsed.itemsFile}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const mergedItems = [...fileItems, ...parsed.items];

    const spec: WorkPlanSpec = {
      ...baseSpec,
      brief: brief.trim(),
      projectPath: parsed.projectPath ? resolve(context.cwd, parsed.projectPath) : (baseSpec.projectPath ?? context.cwd),
      ...(parsed.title ? { title: parsed.title } : {}),
      ...(parsed.mode ? { mode: parsed.mode } : {}),
      ...(parsed.workers.length > 0 ? { workers: parsed.workers } : {}),
      ...(parsed.synthesize !== undefined ? { synthesize: parsed.synthesize } : {}),
      ...(mergedItems.length > 0 ? { items: mergedItems } : {}),
      ...(parsed.optionalIndices ? { optionalIndices: parsed.optionalIndices } : {}),
      ...(parsed.minCompleted !== undefined ? { minCompleted: parsed.minCompleted } : {}),
      ...(parsed.concurrency !== undefined ? { concurrency: parsed.concurrency } : {}),
      ...(parsed.worktrees !== undefined ? { worktrees: parsed.worktrees } : {}),
      ...(parsed.lifecycle ? { lifecycle: parsed.lifecycle } : {}),
      ...(parsed.representativePage ? { representativePage: parsed.representativePage } : {}),
      ...(parsed.pages.length > 0 ? { pages: parsed.pages } : {}),
      ...(parsed.channel ? { channel: parsed.channel } : {}),
      ...(parsed.connectionId ? { connectionId: parsed.connectionId } : {}),
      ...(parsed.baseSha ? { baseSha: parsed.baseSha } : {}),
      ...(parsed.role ? { role: parsed.role } : {}),
      ...(parsed.lead ? { lead: parsed.lead } : {}),
      ...(parsed.runId ? { runId: parsed.runId } : {}),
      ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
      ...(parsed.dryRun ? { dryRun: true } : {}),
      requesterId: await resolveCommandSenderId(baseSpec.requesterId, context.cwd, context.env),
    };

    const contract = parsed.runContract !== undefined ? readRunContract(context.cwd, parsed.runContract) : baseSpec.runContract;
    if (contract !== undefined) {
      spec.runContract = parseRunContractInput(contract, { ask: false });
      await requireRunContracts(brokerUrl, socketPath);
    }
    if (spec.minCompleted !== undefined || spec.optionalIndices !== undefined) {
      await requireWorkCoverage(brokerUrl, socketPath);
    }
    if (parsed.routes) {
      try {
        spec.workers = applyWorkerRoutes(spec.workers ?? [], parsed.routes);
      } catch (error) {
        throw new ScoutCliError(error instanceof Error ? error.message : String(error));
      }
    }
    if (parsed.watch) {
      const planned = typeof baseSpec.watch === "string" ? { setup: baseSpec.watch } : baseSpec.watch;
      spec.watch = { ...planned, ...watchRequestFromFlags(parsed.watch, spec.projectPath) };
    }
    if (spec.watch !== undefined) await requireWatchSetups(brokerUrl, socketPath);
    const result = await requestScoutBrokerJson<WorkStartResponse>(brokerUrl, "/v1/work/start", {
      method: "POST",
      headers: { [SCOUT_INCLUDE_HEADER]: "machine" },
      body: spec,
      socketPath,
      signal: AbortSignal.timeout(30_000),
    }).catch((error: unknown) => {
      const refusal = workStartRefusal(error);
      throw refusal ? new ScoutCliError(refusal) : error;
    });
    context.output.writeValue(result, () => formatWorkStartReceipt(result));
    return;
  }

  if (parsed.action === "work_list") {
    const query = new URLSearchParams();
    if (parsed.state) query.set("state", parsed.state);
    if (parsed.mode) query.set("mode", parsed.mode);
    const path = query.size > 0 ? `/v1/work/runs?${query.toString()}` : "/v1/work/runs";
    const result = await requestScoutBrokerJson<{ runs: WorkRunSummary[] }>(brokerUrl, path, {
      socketPath,
      signal: AbortSignal.timeout(5_000),
    });
    const runs = parsed.swarmOnly
      ? result.runs.filter((run) => run.topology.isSwarm)
      : result.runs;
    context.output.writeValue({ runs }, () => formatWorkRunsTable(runs));
    return;
  }

  if (parsed.action === "work_status" && parsed.usage) {
    const usage = await requestScoutBrokerJson<WorkRunUsage>(brokerUrl,
      `/v1/work/runs/${encodeURIComponent(parsed.id)}?usage=1`, { socketPath, signal: AbortSignal.timeout(5_000) });
    if (!Array.isArray(usage.participants)) throw new ScoutCliError("This runtime does not support work usage.");
    context.output.writeValue(usage, () => formatWorkUsage(usage));
    return;
  }

  if (parsed.action === "work_status") {
    try {
      const detail = await requestScoutBrokerJson<WorkRunSummary>(
        brokerUrl,
        `/v1/work/runs/${encodeURIComponent(parsed.id)}`,
        { socketPath, signal: AbortSignal.timeout(5_000) },
      );
      if (parsed.base) {
        const evidence = await workEvidence(context.cwd, detail.workId, parsed.base, parsed.deployed);
        context.output.writeValue({ ...detail, evidence }, () => formatWorkRunDetail(detail) + "\n" + formatWorkEvidence(evidence));
        return;
      }
      context.output.writeValue(detail, () => formatWorkRunDetail(detail));
      return;
    } catch (error) {
      if (parsed.base) throw error;
      // Fall back to sweep status when the user passed a sweep runId directly.
      const sweepDetail = await requestScoutBrokerJson<BrokerWorkSweepDetail>(
        brokerUrl,
        `/v1/work/sweeps/${encodeURIComponent(parsed.id)}`,
        { socketPath, signal: AbortSignal.timeout(5_000) },
      ).catch(() => null);
      if (sweepDetail) {
        context.output.writeValue(sweepDetail, () => formatSweepDetail(sweepDetail));
        return;
      }
      throw error;
    }
  }

  if (parsed.action === "work_wait") {
    const { run, timedOut } = await waitForWorkRun(brokerUrl, parsed.id, {
      timeoutSeconds: parsed.timeoutSeconds,
      socketPath,
      onUpdate: (snap) => {
        context.stderr(`[work ${snap.workId}] ${snap.state} (${snap.coverage?.completed ?? snap.topology.completedCount}/${snap.coverage?.total ?? snap.topology.memberCount} done)`);
      },
    });
    context.output.writeValue({ ...run, timedOut }, () => {
      const header = timedOut
        ? `Timed out waiting for ${run.workId} (still ${run.state}; work continues running).\n`
        : "";
      return `${header}${formatWorkRunDetail(run)}`;
    });
    return;
  }

  if (parsed.action === "work_cancel") {
    const result = await requestScoutBrokerJson<WorkCancelResponse>(
      brokerUrl,
      `/v1/work/${encodeURIComponent(parsed.id)}/cancel`,
      {
        method: "POST",
        body: parsed.reason ? { reason: parsed.reason } : {},
        socketPath,
        signal: AbortSignal.timeout(10_000),
      },
    );
    context.output.writeValue(result, () => {
      const flightsNote = result.cancelledFlightIds.length > 0
        ? ` (${result.cancelledFlightIds.length} active flight${result.cancelledFlightIds.length === 1 ? "" : "s"} cancelled)`
        : "";
      if (result.alreadyTerminal) return `${result.workId} already ${result.state}.`;
      return `Cancelled ${result.workId}${flightsNote}.`;
    });
    return;
  }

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
