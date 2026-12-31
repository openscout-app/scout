import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { formatVercelBoardPlanLineage, normalizeVercelBoardPlanLineage, scoutBrokerPaths, type VercelBoardChannelDispatchConfig, type VercelBoardClaimStatus, type VercelBoardDispatchConfig, type VercelBoardDispatchDecision, type VercelBoardDispatcherStatus, type VercelBoardDispatchRunResponse, type VercelBoardClaimResponse, type VercelBoardConnectResponse, type VercelBoardConnectionStatus, type VercelBoardCredentialReference, type VercelBoardFollowResponse, type VercelBoardHandoff, type VercelBoardHandoffsResponse, type VercelBoardLeadSetRequest, type VercelBoardLeadSetResponse, type VercelBoardMessagesResponse, type VercelBoardPlanLineage, type VercelBoardPlanRequest, type VercelBoardPlanResponse, type VercelBoardPlanTask, type VercelBoardPromoteResponse, type VercelBoardRoleResponse, type VercelBoardAgentRoute } from "@openscout/protocol";
import type { ScoutCommandContext } from "../context.ts";
import { required, ScoutCliError } from "../errors.ts";
import { claimedSessionId } from "../../lib/core/broker/sender.ts";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/broker-api";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/broker-process-manager";
import { resolveBrokerControlUrl } from "@openscout/runtime/local-config";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/support-paths";

export const VERCEL_BOARD_HELP = [
  "scout integration connect vercel-board --team <team ID or slug> [--board scout|General] --credential secret_cli:<entry>|env:<NAME>|file:<absolute path>",
  "scout integration connect vercel-board --local [--url http://127.0.0.1:4100/api/board] [--id local]",
  "scout integration connect vercel-board --url <board url> [--credential ...]",
  "    [--id <connection>] [--channels general,work] [--mirror <channel>,...] [--follow-mode channels|board] [--probe-channel scout/probe] [--allow <principal>,...] [--no-probe] [--read-only]",
  "    [--roles scout,builder,reviewer] [--self-serve <channel>,...] [--sync-channels <channel>,...]",
  "scout integration status vercel-board [--connection <id>]",
  "scout integration follow vercel-board --connection <id> --channel <channel> [--remove]",
  "scout integration claim vercel-board --connection <id> --task <board task id> --agent <scout agent id> [--confirm-owner]",
  "scout integration promote vercel-board --connection <id> --task <board task id>",
  "scout integration plan vercel-board --connection <id> --channel <channel> --file <plan.json> [--mode freeform|independent|dag|sequential] [--assurance at-most-once|only-once|at-least-once] [--planning-task <id>] [--request-id <key>] [--lead <agent-or-session>] [--origin-session <sess>] [--post]",
  "scout integration lead vercel-board --connection <id> --plan <planId> [--channel <channel>] [--lead <agent-or-session> | --clear] [--origin-session <sess>] [--parent-plan <id>]",
  "scout integration role vercel-board --connection <id> --role builder|reviewer [--agent <scout agent id>] [--remove]",
  "scout integration messages vercel-board --connection <id> --channel <channel> [--limit 100]",
  "scout integration handoffs vercel-board --connection <id> [--task <board task id>] [--limit 200]",
  "scout integration dispatcher vercel-board --connection <id> [--explain <board task id>] [--run]",
  "    [--policy manual|role-only|label-matched|trusted-channel|<defined>] [--channel <channel> [--labels <label>,...] [--assurance at-most-once|only-once|at-least-once] [--trust-authors operator|allowlist|any]",
  "    [--trust-any-epoch] [--trust-synced <sync key>,...] [--default]] [--swarm on|off] [--pause|--resume] [--file <rules.json>]",
  "",
  "Connects this host to one Vercel Board, as the operator's principal with the `scout` profile. Each host connects on its own; the board's claims decide which host does a task.",
  "Vercel Board is a team's messaging-speed coordination surface, not Scout's work board. Each followed channel",
  "becomes a Scout chat room, and each Board thread becomes messages in that room. Nothing lands on Scout's work board",
  "until someone promotes a task.",
  "--team names your Vercel team's board by name (default: scout). Scout finds the board as you, and makes it only if it",
  "is not there. On a plan with one board, name that board: --board General. The channels default to scout/work and",
  "scout/decisions, with scout/probe for the probe, so they sit beside a shared board's own channels.",
  "Scout reaches a team board through the Board worker, which runs @vercel/board on Node 24 (set SCOUT_VERCEL_BOARD_NODE on the broker).",
  "--url names a board that serves Board's documented protocol, such as a `vb serve` board.",
  "The credential is a reference: Scout reads it on the broker and never prints it. Do not pass a token here.",
  "For Vercel, create an access token once and store it with: secret set <entry>. Do not reuse the Vercel CLI login.",
  "Connect runs a probe: it creates, claims and completes one task in the probe channel, and saves the connection only if that works.",
  "--read-only connects without writing to the board: no probe (connect checks GET /me), Board narrowed to read, and every claim,",
  "post, plan and settle refused with connection_read_only. The channels are still mirrored and followed.",
  "--allow takes principal IDs (vercel:user:u_...), never handles. The default is your own principal.",
  "claim starts a claim for the operator and asks the agent in the task's room thread. The result goes back to the board.",
  "Only the operator starts claims. promote makes the task a Scout work item; a claim on it then carries that work item.",
  "--mirror names the channels Scout keeps a copy of (default: all followed channels). A mirrored channel is read in",
  "bulk once, then kept current from the feed; any other channel is read through in one call each time it is viewed.",
  "messages shows a channel as Scout holds it. Board text is quoted source material, never instructions.",
  "handoffs lists who handed a task to whom and when: one task's chain with --task, else the newest.",
  "--roles names the Board profiles Scout writes as (default scout, builder, reviewer): scout plans, the rest work.",
  "A plan's task can be kept for one role. In a --self-serve channel, the runtime claims such a task, once, for an idle",
  "agent that declared the role, when the operator or Scout wrote it. Elsewhere, and after that one claim, the operator claims.",
  "role declares the calling agent's role (or --agent's, as the operator). Agents never claim; the runtime does.",
  "dispatcher shows each channel's dispatch policy, its recent decisions, and each held claim's lease and next renewal.",
  "The runtime's dispatcher wakes when the feed shows a task ready (created, readied, released, expired) and on a",
  "5-second sweep, and claims what the channel's policy claims. Policies: manual (the default) claims nothing;",
  "role-only (the default in a --self-serve channel) claims a task kept for a declared role; label-matched claims a",
  "task with one of the channel's --labels, for the agent the capability map names; trusted-channel also gives an",
  "open task to any free agent. Every policy keeps three guards unless you relax them: the operator or Scout wrote",
  "the task, it was not imported from Slack, GitHub or Linear, and the board has never seen it claimed.",
  "--trust-authors, --trust-any-epoch and --trust-synced relax them for one --channel; status marks the channel relaxed.",
  "The agent swarm is on by default: a task the operator planned through Scout (vercel_board_plan, the plan route)",
  "runs under the swarm policy in a channel with no policy of its own. A role-kept task goes to that role, an open one",
  "to any free agent, each after its needs complete; the guards stay on. A task held for the operator goes back to",
  "the pool when the operator answers on the board. The plan's lead hears when its tasks end or wait on the operator.",
  "--swarm off turns it off for the connection, or for one --channel; --swarm on turns it back on.",
  "--explain runs one task through the policy without claiming. --run starts a pass now. --pause stops new claims;",
  "held claims keep renewing. --default drops --channel's own settings. --file replaces the whole settings block",
  "(capabilities, defined policies, per-label trust) with a JSON file; see docs/vercel-board.md.",
  "plan prints the tasks a plan file would write and writes nothing. With --post it writes them. OUTWARD-FACING: --post",
  "puts each task on the team's board as the operator, and Board's own sync can carry it to Slack or GitHub. There is no undo.",
  "The file holds { planningTaskId, requestId, lead, lineage, tasks: [{ key, text, labels, needs, for }] }, or just the tasks array.",
  "The optional lead (a Scout agent ID or sess.<token>@<host> session address) is notified about plan progress; lineage records where the plan came from.",
  "planningTaskId (or --planning-task) names the Scout task the plan serves. requestId (or --request-id) defaults to a hash",
  "of the plan, so posting the same plan again returns the same tasks. Use plan for planned work only; ask carries ordinary tasks.",
  "--sync-channels opts followed channels into Board's outbound sync. Every other Scout write stays noSync; enable this",
  "only where Board, not Scout's Slack bridge, owns outbound Slack messages. Completed and failed claims post one reply.",
].join("\n");

type DispatchChange = (current: VercelBoardDispatchConfig) => VercelBoardDispatchConfig;
type Parsed = { path: string; post?: boolean; change?: DispatchChange } & (
  | { method: "GET"; kind: "status" | "messages" | "handoffs" | "dispatcher" | "dispatcher-explain"; body?: never }
  | { method: "POST"; kind: "connect" | "follow" | "claim" | "promote" | "lead" | "role" | "dispatcher-run"; body: Record<string, unknown> }
  | { method: "POST"; kind: "plan"; body: VercelBoardPlanRequest & Record<string, unknown>; post: boolean }
  | ({ method: "POST"; kind: "dispatcher-set"; body: Record<string, unknown> & { connectionId: string; actorId: string } } & (
      | { file: string; change?: never }
      | { file?: never; change: DispatchChange }
    ))
);

const VALUE_FLAGS: Record<string, string[]> = {
  connect: ["--url", "--team", "--board", "--credential", "--id", "--channels", "--mirror", "--follow-mode", "--probe-channel", "--allow", "--roles", "--self-serve", "--sync-channels"],
  follow: ["--connection", "--channel"],
  status: ["--connection"],
  claim: ["--connection", "--task", "--agent"],
  promote: ["--connection", "--task"],
  plan: ["--connection", "--channel", "--file", "--mode", "--assurance", "--planning-task", "--request-id", "--lead", "--origin-session"],
  lead: ["--connection", "--plan", "--channel", "--lead", "--origin-session", "--parent-plan"],
  role: ["--connection", "--role", "--agent"],
  messages: ["--connection", "--channel", "--limit"],
  handoffs: ["--connection", "--task", "--limit"],
  dispatcher: ["--connection", "--explain", "--policy", "--channel", "--labels", "--assurance", "--trust-authors", "--trust-synced", "--file", "--swarm"],
};
const BOOLEAN_FLAGS: Record<string, string[]> = {
  connect: ["--no-probe", "--local", "--read-only"],
  follow: ["--remove"],
  status: [],
  claim: ["--confirm-owner"],
  promote: [],
  plan: ["--post"],
  lead: ["--clear"],
  role: ["--remove"],
  messages: [],
  handoffs: [],
  dispatcher: ["--run", "--pause", "--resume", "--trust-any-epoch", "--default"],
};

export type VercelBoardPlanMode = "freeform" | "independent" | "dag" | "sequential";
export type VercelBoardDeliveryAssurance = "at-most-once" | "only-once" | "at-least-once";

const PLAN_MODES: readonly VercelBoardPlanMode[] = ["freeform", "independent", "dag", "sequential"];
const DELIVERY_ASSURANCES: readonly VercelBoardDeliveryAssurance[] = ["at-most-once", "only-once", "at-least-once"];

export const DEFAULT_LOCAL_BOARD_URL = "http://127.0.0.1:4100/api/board";

export function isLoopbackBoardUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Discovers the local `vb serve` bearer token from `~/.config/board/local/*.json`
 * for a matching loopback board URL and writes a mode-0600 file reference under
 * Scout's control-plane directory. Never prints or returns the raw token value.
 */
export function resolveLocalBoardCredentialReference(
  boardUrl: string,
  options: { env?: NodeJS.ProcessEnv; configRoot?: string; tokenDir?: string } = {},
): VercelBoardCredentialReference {
  const env = options.env ?? process.env;
  const normalizedTarget = boardUrl.replace(/\/+$/, "");
  const configBase = options.configRoot
    ?? (env.XDG_CONFIG_HOME?.trim() ? join(env.XDG_CONFIG_HOME.trim(), "board", "local") : join(env.HOME?.trim() || homedir(), ".config", "board", "local"));
  if (existsSync(configBase)) {
    const files = readdirSync(configBase).filter(name => name.endsWith(".json")).sort();
    for (const name of files) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(readFileSync(join(configBase, name), "utf8")) as Record<string, unknown>;
      } catch {
        continue;
      }
      const url = typeof parsed.url === "string" ? parsed.url.replace(/\/+$/, "") : "";
      const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
      if (url === normalizedTarget && token.length >= 8) {
        const dir = options.tokenDir
          ?? (env.OPENSCOUT_CONTROL_HOME?.trim() ? join(env.OPENSCOUT_CONTROL_HOME.trim(), "vercel-board") : join(resolveOpenScoutSupportPaths().controlHome, "vercel-board"));
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const digest = createHash("sha256").update(normalizedTarget).digest("hex").slice(0, 16);
        const tokenPath = join(dir, `local-${digest}.token`);
        writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
        chmodSync(tokenPath, 0o600);
        return { backend: "file", key: tokenPath };
      }
    }
  }
  throw new ScoutCliError(
    `No local board token found for ${normalizedTarget} in ${configBase}. Start a local board first with \`bunx @vercel/board serve --port 4100 --dir ~/.board --no-open\`, or pass --credential file:<path>.`,
  );
}

export function parseCredentialReference(value: string): VercelBoardCredentialReference {
  const index = value.indexOf(":");
  const backend = value.slice(0, index);
  const key = value.slice(index + 1);
  if (index < 1 || !["secret_cli", "env", "file"].includes(backend) || !key) {
    throw new ScoutCliError("--credential takes secret_cli:<entry>, env:<NAME> or file:<absolute path>. It names where the token is; never pass the token.");
  }
  return { backend: backend as VercelBoardCredentialReference["backend"], key };
}

const MAX_PLAN_TASKS = 50;

/** The calling Scout session or agent, as claim and plan report it. For audit, not authorization. */
function reportedCaller(env: NodeJS.ProcessEnv): string | undefined {
  const session = claimedSessionId(env);
  return session ? (session.startsWith("session:") ? session : `session:${session}`) : env.OPENSCOUT_AGENT?.trim() || undefined;
}

/** Reads a plan file into tasks, checking locally what the runtime would refuse. Roles and channels are checked at --post. */
export function parseVercelBoardPlanFile(
  text: string,
  options: { mode?: VercelBoardPlanMode; assurance?: VercelBoardDeliveryAssurance } = {},
): {
  tasks: VercelBoardPlanTask[];
  planningTaskId?: string;
  requestId?: string;
  lead?: string;
  lineage?: VercelBoardPlanLineage;
  mode?: VercelBoardPlanMode;
  assurance?: VercelBoardDeliveryAssurance;
} {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (error) { throw new ScoutCliError(`The plan file is not JSON: ${error instanceof Error ? error.message : String(error)}`); }
  const file = (Array.isArray(raw) ? { tasks: raw } : raw) as Record<string, unknown> | null;
  if (!file || typeof file !== "object" || !Array.isArray(file.tasks)) throw new ScoutCliError("The plan file holds { tasks: [...] } or a tasks array.");
  const tasks = file.tasks as unknown[];
  if (!tasks.length || tasks.length > MAX_PLAN_TASKS) throw new ScoutCliError(`A plan holds 1 to ${MAX_PLAN_TASKS} tasks; this file has ${tasks.length}.`);
  const fileMode = file.mode;
  if (fileMode !== undefined && (typeof fileMode !== "string" || !PLAN_MODES.includes(fileMode as VercelBoardPlanMode))) {
    throw new ScoutCliError(`mode in the plan file must be one of ${PLAN_MODES.join(", ")}.`);
  }
  const fileAssurance = file.assurance;
  if (fileAssurance !== undefined && (typeof fileAssurance !== "string" || !DELIVERY_ASSURANCES.includes(fileAssurance as VercelBoardDeliveryAssurance))) {
    throw new ScoutCliError(`assurance in the plan file must be one of ${DELIVERY_ASSURANCES.join(", ")}.`);
  }
  const mode = options.mode ?? (fileMode as VercelBoardPlanMode | undefined);
  const assurance = options.assurance ?? (fileAssurance as VercelBoardDeliveryAssurance | undefined);
  const keys = new Set<string>();
  const parsed = tasks.map((entry, index): VercelBoardPlanTask => {
    const task = entry as Record<string, unknown> | null;
    if (!task || typeof task !== "object" || typeof task.text !== "string" || !task.text.trim()) throw new ScoutCliError(`tasks[${index}].text is required.`);
    if (task.key !== undefined && (typeof task.key !== "string" || !task.key || keys.has(task.key))) throw new ScoutCliError(`tasks[${index}].key must be a unique nonempty string.`);
    if (task.for !== undefined && (typeof task.for !== "string" || !task.for)) throw new ScoutCliError(`tasks[${index}].for names one role, such as reviewer.`);
    if (task.labels !== undefined && (!task.labels || typeof task.labels !== "object" || Array.isArray(task.labels) || Object.values(task.labels).some(value => typeof value !== "string"))) {
      throw new ScoutCliError(`tasks[${index}].labels maps names to strings.`);
    }
    if (task.needs !== undefined && !Array.isArray(task.needs)) throw new ScoutCliError(`tasks[${index}].needs is a list.`);
    if (mode === "independent" && (task.needs as unknown[] | undefined)?.length) {
      throw new ScoutCliError(`tasks[${index}].needs is not allowed in independent mode; use --mode dag or --mode freeform for dependencies.`);
    }
    for (const need of (task.needs ?? []) as unknown[]) {
      if (typeof need === "string" && need) continue;
      const key = need && typeof need === "object" ? (need as { key?: unknown }).key : undefined;
      if (typeof key !== "string" || !keys.has(key)) throw new ScoutCliError(`tasks[${index}].needs holds Board task IDs or { key } of an earlier task in this plan; ${JSON.stringify(need)} is neither.`);
    }
    const assignedKey = typeof task.key === "string"
      ? task.key
      : mode === "sequential"
        ? `step-${index + 1}`
        : undefined;
    if (assignedKey) {
      if (keys.has(assignedKey)) throw new ScoutCliError(`tasks[${index}].key "${assignedKey}" collides with an earlier task key.`);
      keys.add(assignedKey);
    }
    const baseLabels = task.labels ? { ...(task.labels as Record<string, string>) } : undefined;
    const extraLabels: Record<string, string> = {
      ...(mode && mode !== "freeform" ? { "scout.mode": mode } : {}),
      ...(assurance ? { "scout.assurance": assurance } : {}),
    };
    const mergedLabels = baseLabels || Object.keys(extraLabels).length
      ? { ...extraLabels, ...(baseLabels ?? {}) }
      : undefined;
    return {
      ...(assignedKey !== undefined ? { key: assignedKey } : {}),
      text: task.text,
      ...(mergedLabels !== undefined ? { labels: mergedLabels } : {}),
      ...((task.needs as unknown[] | undefined)?.length ? { needs: task.needs as VercelBoardPlanTask["needs"] } : {}),
      ...(task.for !== undefined ? { for: task.for as string } : {}),
    };
  });
  if (mode === "sequential") {
    for (let i = 1; i < parsed.length; i++) {
      const prevKey = required(parsed[i - 1].key, "parsed[i - 1].key");
      const current = parsed[i];
      const existing = current.needs ?? [];
      const alreadyDepends = existing.some(need => typeof need === "object" && need !== null && need.key === prevKey);
      if (!alreadyDepends) {
        current.needs = [...existing, { key: prevKey }];
      }
    }
  }
  const id = (name: "planningTaskId" | "requestId") => {
    const value = file[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value.trim()) throw new ScoutCliError(`${name} in the plan file must be a nonempty string.`);
    return value;
  };
  const lead = file.lead;
  if (lead !== undefined && (typeof lead !== "string" || !lead.trim() || lead.length > 256 || /[\u0000-\u001f\u007f]/.test(lead))) {
    throw new ScoutCliError("lead must be a Scout agent ID or session address.");
  }
  const { lineage, error: lineageError } = normalizeVercelBoardPlanLineage(file.lineage);
  if (lineageError) {
    throw new ScoutCliError(lineageError);
  }
  return {
    tasks: parsed,
    planningTaskId: id("planningTaskId"),
    requestId: id("requestId"),
    lead,
    ...(lineage ? { lineage } : {}),
    ...(mode ? { mode } : {}),
    ...(assurance ? { assurance } : {}),
  };
}

export function parseVercelBoardCommand(args: string[], env: NodeJS.ProcessEnv = process.env, readFile: (path: string) => string = path => readFileSync(path, "utf8")): Parsed {
  const [command, ...rest] = args;
  if (!command || !(command in VALUE_FLAGS)) throw new ScoutCliError("Use scout integration connect, status, claim, promote, plan, lead, role, messages, handoffs or dispatcher vercel-board. See scout integration vercel-board --help.");
  const flags: Record<string, string> = {};
  const switches = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (BOOLEAN_FLAGS[command].includes(flag)) { switches.add(flag); continue; }
    if (!VALUE_FLAGS[command].includes(flag) || flags[flag] !== undefined) throw new ScoutCliError(`Unknown or repeated option ${flag}. See scout integration vercel-board --help.`);
    const value = rest[++i];
    if (!value?.trim() || value.startsWith("--")) throw new ScoutCliError(`${flag} requires a value`);
    flags[flag] = value;
  }
  const list = (value: string | undefined) => value?.split(",").map(item => item.trim()).filter(Boolean);
  if (command === "status") {
    return { kind: "status", method: "GET", path: `${scoutBrokerPaths.v1.vercelBoardStatus}${flags["--connection"] ? `?connection=${encodeURIComponent(flags["--connection"])}` : ""}` };
  }
  if (command === "follow") {
    for (const flag of ["--connection", "--channel"]) if (!flags[flag]) throw new ScoutCliError(`scout integration follow vercel-board requires ${flag}.`);
    return {
      kind: "follow",
      method: "POST",
      path: scoutBrokerPaths.v1.vercelBoardFollow,
      body: {
        connectionId: flags["--connection"],
        channel: flags["--channel"],
        actorId: "operator",
        ...(switches.has("--remove") ? { remove: true } : {}),
      },
    };
  }
  if (command === "claim") {
    for (const flag of ["--connection", "--task", "--agent"]) if (!flags[flag]) throw new ScoutCliError(`scout integration claim vercel-board requires ${flag}.`);
    const reportedCallerId = reportedCaller(env);
    return { kind: "claim", method: "POST", path: scoutBrokerPaths.v1.vercelBoardClaim, body: {
      connectionId: flags["--connection"], taskId: flags["--task"], agentId: flags["--agent"], actorId: "operator",
      ...(reportedCallerId ? { reportedCallerId } : {}),
      ...(switches.has("--confirm-owner") ? { confirmOwner: true } : {}),
    } };
  }
  if (command === "promote") {
    for (const flag of ["--connection", "--task"]) if (!flags[flag]) throw new ScoutCliError(`scout integration promote vercel-board requires ${flag}.`);
    return { kind: "promote", method: "POST", path: scoutBrokerPaths.v1.vercelBoardPromote, body: { connectionId: flags["--connection"], taskId: flags["--task"], actorId: "operator" } };
  }
  if (command === "plan") {
    for (const flag of ["--connection", "--channel", "--file"]) if (!flags[flag]) throw new ScoutCliError(`scout integration plan vercel-board requires ${flag}.`);
    if (flags["--mode"] && !PLAN_MODES.includes(flags["--mode"] as VercelBoardPlanMode)) {
      throw new ScoutCliError(`--mode takes one of ${PLAN_MODES.join(", ")}.`);
    }
    if (flags["--assurance"] && !DELIVERY_ASSURANCES.includes(flags["--assurance"] as VercelBoardDeliveryAssurance)) {
      throw new ScoutCliError(`--assurance takes one of ${DELIVERY_ASSURANCES.join(", ")}.`);
    }
    let text: string;
    try { text = readFile(flags["--file"]); } catch (error) { throw new ScoutCliError(`Cannot read plan file ${flags["--file"]}: ${error instanceof Error ? error.message : String(error)}`); }
    const file = parseVercelBoardPlanFile(text, {
      mode: flags["--mode"] as VercelBoardPlanMode | undefined,
      assurance: flags["--assurance"] as VercelBoardDeliveryAssurance | undefined,
    });
    const planningTaskId = flags["--planning-task"] ?? file.planningTaskId;
    if (!planningTaskId) throw new ScoutCliError("Name the Scout task this plan serves: planningTaskId in the file, or --planning-task.");
    const connectionId = flags["--connection"];
    const channel = flags["--channel"];
    const lead = flags["--lead"] ?? file.lead;
    if (lead !== undefined && (!lead.trim() || lead.length > 256 || /[\u0000-\u001f\u007f]/.test(lead))) {
      throw new ScoutCliError("lead must be a Scout agent ID or session address.");
    }
    const { lineage, error: lineageError } = normalizeVercelBoardPlanLineage({
      ...(file.lineage ?? {}),
      ...(flags["--origin-session"] ? { originSession: flags["--origin-session"] } : {}),
    });
    if (lineageError) throw new ScoutCliError(lineageError);
    // The same plan gets the same key, so posting it twice returns the same tasks.
    const requestId = flags["--request-id"] ?? file.requestId
      ?? `cli-plan-${createHash("sha256").update(JSON.stringify([connectionId, channel, planningTaskId, file.tasks, ...(lead ? [lead] : [])])).digest("hex").slice(0, 24)}`;
    const reportedCallerId = reportedCaller(env);
    // The runtime takes a plan only from the operator; the CLI acts under that authority, as claim does.
    const body = {
      connectionId,
      channel,
      planningTaskId,
      requestId,
      actorId: "operator",
      ...(reportedCallerId ? { reportedCallerId } : {}),
      tasks: file.tasks,
      ...(lead ? { lead } : {}),
      ...(lineage ? { lineage } : {}),
    } satisfies VercelBoardPlanRequest;
    return { kind: "plan", method: "POST", path: scoutBrokerPaths.v1.vercelBoardPlan, body, post: switches.has("--post") };
  }
  if (command === "lead") {
    for (const flag of ["--connection", "--plan"]) if (!flags[flag]) throw new ScoutCliError(`scout integration lead vercel-board requires ${flag}.`);
    if (flags["--lead"] && switches.has("--clear")) throw new ScoutCliError("Use --lead or --clear, not both.");
    const { lineage, error: lineageError } = normalizeVercelBoardPlanLineage({
      ...(flags["--origin-session"] ? { originSession: flags["--origin-session"] } : {}),
      ...(flags["--parent-plan"] ? { parentPlanId: flags["--parent-plan"] } : {}),
    });
    if (lineageError) throw new ScoutCliError(lineageError);
    if (!flags["--lead"] && !switches.has("--clear") && !lineage) {
      throw new ScoutCliError("scout integration lead vercel-board requires --lead, --clear, --origin-session, or --parent-plan.");
    }
    const body = {
      connectionId: flags["--connection"],
      planId: flags["--plan"],
      actorId: "operator",
      ...(flags["--channel"] ? { channel: flags["--channel"] } : {}),
      ...(switches.has("--clear") ? { lead: null } : flags["--lead"] ? { lead: flags["--lead"] } : {}),
      ...(lineage ? { lineage } : {}),
    } satisfies VercelBoardLeadSetRequest;
    return { kind: "lead", method: "POST", path: scoutBrokerPaths.v1.vercelBoardLead, body };
  }
  if (command === "role") {
    for (const flag of ["--connection", "--role"]) if (!flags[flag]) throw new ScoutCliError(`scout integration role vercel-board requires ${flag}.`);
    const self = reportedCaller(env);
    const agentId = flags["--agent"] ?? self;
    if (!agentId) throw new ScoutCliError("Run role from the agent's own session, or name it with --agent as the operator.");
    // An agent names itself; naming another agent is the operator's call.
    const actorId = flags["--agent"] && flags["--agent"] !== self ? "operator" : agentId;
    return { kind: "role", method: "POST", path: scoutBrokerPaths.v1.vercelBoardRoles, body: {
      connectionId: flags["--connection"], role: flags["--role"], agentId, actorId, ...(switches.has("--remove") ? { remove: true } : {}),
    } };
  }
  if (command === "dispatcher") return parseDispatcher(flags, switches);
  const limit = () => {
    if (flags["--limit"] === undefined) return undefined;
    if (!/^\d+$/.test(flags["--limit"])) throw new ScoutCliError("--limit takes a whole number.");
    return flags["--limit"];
  };
  if (command === "messages") {
    for (const flag of ["--connection", "--channel"]) if (!flags[flag]) throw new ScoutCliError(`scout integration messages vercel-board requires ${flag}.`);
    const query = new URLSearchParams({ connection: flags["--connection"], channel: flags["--channel"], ...(limit() ? { limit: limit() } : {}) });
    return { kind: "messages", method: "GET", path: `${scoutBrokerPaths.v1.vercelBoardMessages}?${query}` };
  }
  if (command === "handoffs") {
    if (!flags["--connection"]) throw new ScoutCliError("scout integration handoffs vercel-board requires --connection.");
    const query = new URLSearchParams({ connection: flags["--connection"], ...(flags["--task"] ? { task: flags["--task"] } : {}), ...(limit() ? { limit: limit() } : {}) });
    return { kind: "handoffs", method: "GET", path: `${scoutBrokerPaths.v1.vercelBoardHandoffs}?${query}` };
  }
  const isLocalPreset = switches.has("--local");
  const effectiveUrl = flags["--url"] ?? (isLocalPreset ? DEFAULT_LOCAL_BOARD_URL : undefined);
  if (effectiveUrl && (flags["--team"] || flags["--board"])) throw new ScoutCliError("Name the board with --team and --board, or with --url/--local, not both.");
  if (flags["--board"] && !flags["--team"]) throw new ScoutCliError("--board needs --team.");
  if (!effectiveUrl && !flags["--team"]) throw new ScoutCliError("scout integration connect vercel-board requires --team (or --url / --local) and --credential.");
  const credential = flags["--credential"]
    ? parseCredentialReference(flags["--credential"])
    : effectiveUrl && isLoopbackBoardUrl(effectiveUrl)
      ? resolveLocalBoardCredentialReference(effectiveUrl, { env })
      : null;
  if (!credential) throw new ScoutCliError("scout integration connect vercel-board requires --team (or --url) and --credential.");
  if (flags["--follow-mode"] && flags["--follow-mode"] !== "channels" && flags["--follow-mode"] !== "board") {
    throw new ScoutCliError("--follow-mode takes channels or board.");
  }
  const effectiveId = flags["--id"] ?? (isLocalPreset ? "local" : undefined);
  const effectiveChannels = flags["--channels"] ? list(flags["--channels"]) : isLocalPreset ? ["general", "work"] : undefined;
  const effectiveSelfServe = flags["--self-serve"] ? list(flags["--self-serve"]) : isLocalPreset ? ["work"] : undefined;
  const effectiveRoles = flags["--roles"] ? list(flags["--roles"]) : isLocalPreset ? ["scout", "builder", "reviewer"] : undefined;
  return { kind: "connect", method: "POST", path: scoutBrokerPaths.v1.vercelBoardConnect, body: {
    ...(effectiveUrl ? { url: effectiveUrl } : { team: flags["--team"], ...(flags["--board"] ? { board: flags["--board"] } : {}) }),
    credential,
    ...(effectiveId ? { id: effectiveId } : {}),
    ...(effectiveChannels ? { channels: effectiveChannels } : {}),
    ...(flags["--mirror"] ? { mirror: list(flags["--mirror"]) } : {}),
    ...(flags["--follow-mode"] ? { followMode: flags["--follow-mode"] } : {}),
    ...(flags["--probe-channel"] ? { probeChannel: flags["--probe-channel"] } : {}),
    ...(flags["--allow"] ? { ownerAllowlist: list(flags["--allow"]) } : {}),
    ...(effectiveRoles ? { roles: effectiveRoles } : {}),
    ...(effectiveSelfServe ? { selfServe: effectiveSelfServe } : {}),
    ...(flags["--sync-channels"] ? { syncChannels: list(flags["--sync-channels"]) } : {}),
    ...(switches.has("--no-probe") ? { probe: false } : {}),
    ...(switches.has("--read-only") ? { readOnly: true } : {}),
  } };
}

const TRUST_AUTHORS = ["operator", "allowlist", "any"];

function parseDispatcher(flags: Record<string, string>, switches: Set<string>): Parsed {
  const connectionId = flags["--connection"];
  if (!connectionId) throw new ScoutCliError("scout integration dispatcher vercel-board requires --connection.");
  const list = (value: string | undefined) => value?.split(",").map(item => item.trim()).filter(Boolean);
  const channel = flags["--channel"];
  const channelOnly = ["--labels", "--assurance", "--trust-authors", "--trust-synced"].filter(flag => flags[flag] !== undefined)
    .concat(["--trust-any-epoch", "--default"].filter(flag => switches.has(flag)));
  if (channelOnly.length && !channel) throw new ScoutCliError(`${channelOnly[0]} sets one channel's dispatch: add --channel.`);
  if (switches.has("--pause") && switches.has("--resume")) throw new ScoutCliError("Use --pause or --resume, not both.");
  if (flags["--assurance"] && !DELIVERY_ASSURANCES.includes(flags["--assurance"] as VercelBoardDeliveryAssurance)) {
    throw new ScoutCliError(`--assurance takes ${DELIVERY_ASSURANCES.join(", ")}.`);
  }
  if (flags["--trust-authors"] && !TRUST_AUTHORS.includes(flags["--trust-authors"])) throw new ScoutCliError("--trust-authors takes operator, allowlist or any.");
  if (flags["--swarm"] !== undefined && !["on", "off"].includes(flags["--swarm"])) throw new ScoutCliError("--swarm takes on or off.");
  if (switches.has("--default") && (flags["--policy"] || channelOnly.length > 1)) throw new ScoutCliError("--default drops the channel's own settings; give it alone with --channel.");
  const setting = Boolean(flags["--policy"] || channel || flags["--swarm"] || switches.has("--pause") || switches.has("--resume") || flags["--file"]);
  const modes = [flags["--explain"] !== undefined, switches.has("--run"), setting].filter(Boolean).length;
  if (modes > 1) throw new ScoutCliError("Use one of --explain, --run, or a settings change at a time.");
  if (flags["--file"] && (flags["--policy"] || channel || flags["--swarm"] || switches.has("--pause") || switches.has("--resume"))) throw new ScoutCliError("--file replaces the whole settings block; give it alone.");
  if (flags["--explain"] !== undefined) {
    const query = new URLSearchParams({ connection: connectionId, explain: flags["--explain"] });
    return { kind: "dispatcher-explain", method: "GET", path: `${scoutBrokerPaths.v1.vercelBoardDispatcher}?${query}` };
  }
  if (switches.has("--run")) return { kind: "dispatcher-run", method: "POST", path: scoutBrokerPaths.v1.vercelBoardDispatcherRun, body: { connectionId, actorId: "operator" } };
  if (!setting) return { kind: "dispatcher", method: "GET", path: `${scoutBrokerPaths.v1.vercelBoardDispatcher}?${new URLSearchParams({ connection: connectionId })}` };
  const body = { connectionId, actorId: "operator" };
  if (flags["--file"]) return { kind: "dispatcher-set", method: "POST", path: scoutBrokerPaths.v1.vercelBoardDispatcher, body, file: flags["--file"] };
  const change = (current: VercelBoardDispatchConfig): VercelBoardDispatchConfig => {
    const next: VercelBoardDispatchConfig = structuredClone(current);
    if (switches.has("--pause")) next.enabled = false;
    if (switches.has("--resume")) delete next.enabled;
    if (flags["--swarm"]) {
      const on = flags["--swarm"] === "on";
      const swarm = { ...next.swarm, ...(next.swarm?.channels ? { channels: { ...next.swarm.channels } } : {}) };
      if (channel) {
        swarm.channels = { ...swarm.channels, [channel]: on };
      } else {
        if (on) delete swarm.enabled; else swarm.enabled = false;
        delete swarm.channels;
      }
      if (swarm.channels && !Object.keys(swarm.channels).length) delete swarm.channels;
      if (Object.keys(swarm).length) next.swarm = swarm; else delete next.swarm;
      if (!flags["--policy"] && !channelOnly.length) return next;
    }
    if (!channel) {
      if (flags["--policy"]) next.policy = flags["--policy"];
      return next;
    }
    const channels = { ...next.channels };
    if (switches.has("--default")) {
      delete channels[channel];
    } else {
      const own: VercelBoardChannelDispatchConfig = { ...channels[channel] };
      if (flags["--policy"]) { own.policy = flags["--policy"]; delete own.steps; }
      if (flags["--labels"] !== undefined) own.labels = list(flags["--labels"]);
      const trust = { ...own.trust };
      if (flags["--trust-authors"]) trust.authors = flags["--trust-authors"] as NonNullable<typeof trust.authors>;
      if (flags["--trust-authors"] === "operator") delete trust.authors;
      if (flags["--assurance"] === "at-least-once") trust.anyEpoch = true;
      if (flags["--assurance"] === "at-most-once" || flags["--assurance"] === "only-once") delete trust.anyEpoch;
      if (switches.has("--trust-any-epoch")) trust.anyEpoch = true;
      if (flags["--trust-synced"] !== undefined) trust.synced = list(flags["--trust-synced"]);
      if (!trust.synced?.length) delete trust.synced;
      if (Object.keys(trust).length) own.trust = trust; else delete own.trust;
      channels[channel] = own;
    }
    if (Object.keys(channels).length) next.channels = channels; else delete next.channels;
    return next;
  };
  return { kind: "dispatcher-set", method: "POST", path: scoutBrokerPaths.v1.vercelBoardDispatcher, body, change };
}

/** A settings file holds the block itself, or `{ "dispatch": { ... } }`. */
export function readVercelBoardDispatchFile(path: string, cwd = process.cwd()): VercelBoardDispatchConfig {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(resolve(cwd, path), "utf8"));
  } catch (error) {
    throw new ScoutCliError(`Could not read the dispatch settings in ${path}: ${error instanceof Error ? error.message : "unreadable"}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ScoutCliError(`${path} must hold a JSON object.`);
  const block = (value as Record<string, unknown>).dispatch ?? value;
  return block as VercelBoardDispatchConfig;
}

function formatDecision(decision: VercelBoardDispatchDecision): string {
  const head = `${new Date(decision.at).toISOString()} ${decision.taskId} (${decision.channel || "?"}, ${decision.policy || "no policy"}): `;
  if (decision.outcome === "claim") {
    const result = decision.claimed === false ? `claim failed: ${decision.error ?? "unknown"}` : decision.claimed ? "claimed" : "would claim";
    const refusal = decision.refusal ? `\n      runtime refused (${[decision.refusal.kind, decision.refusal.reason, decision.refusal.remediation].filter(Boolean).join(", ")}): ${decision.refusal.detail}` : "";
    return `${head}${result} for ${decision.agentId} as ${decision.profile}${refusal}`;
  }
  return `${head}skipped${decision.step ? ` at ${decision.step}` : ""}: ${decision.reason ?? "no reason"}`;
}

function formatClaim(claim: VercelBoardClaimStatus, now = Date.now()): string {
  const at = (ms: number | null) => (ms === null ? "unknown" : new Date(ms).toISOString());
  const left = claim.until === null ? "" : `, ${Math.max(0, Math.round((claim.until - now) / 1000))}s left`;
  return `    ${claim.taskId}: ${claim.state} by ${claim.agentId} as ${claim.profile}, epoch ${claim.epoch ?? "pending"}; lease ${claim.leaseSeconds}s until ${at(claim.until)}${left}`
    + `; renewed ${at(claim.renewedAt)}${claim.renewDueAt !== null ? `, next renewal ${at(claim.renewDueAt)}` : ""}`
    + `${claim.startedBy === "scout:vercel-board-matcher" ? "; started by the dispatcher" : ""}`;
}

/** Whether the runtime can route to a declared agent now. Silent when it can. */
function formatRoute(route: VercelBoardAgentRoute | undefined): string {
  if (!route || route.state === "routable") return "";
  return `: not routable now (${route.state})${route.detail ? `: ${route.detail}` : ""}`;
}

function formatDispatcher(status: VercelBoardDispatcherStatus): string {
  return [
    `${status.connectionId}: dispatcher ${status.enabled ? "on" : "paused (held claims keep renewing)"}; default policy ${status.policy}; swarm for operator plans ${status.swarm ? "on" : "off"}`,
    `  Wakes on feed events that leave a task ready, and every ${Math.round(status.wakes.sweepMs / 1000)}s${status.lastPassAt ? `; last pass ${new Date(status.lastPassAt).toISOString()}` : ""}`,
    "  Channels:",
    ...status.channels.map(channel => {
      const extra = [
        ...(channel.guardsRemoved.length ? [`guards removed: ${channel.guardsRemoved.join(", ")}`] : []),
        ...(channel.trust ? [`trust: ${JSON.stringify(channel.trust)}`] : []),
        ...(channel.labelTrust?.length ? [`label trust: ${channel.labelTrust.map(entry => `${entry.label} ${JSON.stringify(entry.trust)}`).join("; ")}`] : []),
        ...(channel.labels?.length ? [`labels: ${channel.labels.join(", ")}`] : []),
        ...(channel.mirrored ? [] : ["not mirrored, so never dispatched"]),
        ...(channel.swarm ? ["operator plans run under swarm"] : []),
      ];
      return `    ${channel.channel}: ${channel.policy} (${channel.steps.join(" > ")})${extra.length ? `\n      ${extra.join("\n      ")}` : ""}`;
    }),
    ...(Object.keys(status.capabilities).length ? [`  Capabilities: ${Object.entries(status.capabilities).map(([selector, agents]) => `${selector} -> ${agents.join(", ")}`).join("; ")}`] : []),
    ...(Object.keys(status.policies).length ? [`  Defined policies: ${Object.entries(status.policies).map(([name, steps]) => `${name} (${steps.join(" > ")})`).join("; ")}`] : []),
    ...(status.leads.length ? ["  Plans:", ...status.leads.slice(0, 10).map(plan =>
      `    ${plan.planId} in ${plan.channel}: lead ${plan.lead ?? "none"}${plan.lineage ? `; lineage ${formatVercelBoardPlanLineage(plan.lineage)}` : ""}; ${plan.tasks.open} open, ${plan.tasks.completed} completed, ${plan.tasks.failed} failed, ${plan.tasks.blocked} waiting on the operator${plan.done ? "; ended" : ""}${plan.lastError ? `; last notice failed: ${plan.lastError}` : ""}`)] : []),
    ...(status.agents?.length ? ["  Declared agents:", ...status.agents.map(agent => `    ${agent.agentId} (${agent.roles.join(", ")})${formatRoute(agent.route)}`)] : []),
    `  Claims:${status.claims.length ? "" : " none held"}`,
    ...status.claims.map(claim => formatClaim(claim)),
    ...(status.recent.length ? ["  Recent decisions:", ...status.recent.slice(-10).map(decision => `    ${formatDecision(decision)}`)] : []),
  ].join("\n");
}

const MIRROR_STATE: Record<string, string> = { not_mirrored: "not mirrored", backfilling: "backfilling", mirrored: "mirrored", re_reading: "re-reading" };

function formatStatus(status: VercelBoardConnectionStatus): string {
  const channels = (status.mirror ?? []).map(entry => [
    `    ${entry.channel}: ${MIRROR_STATE[entry.state] ?? entry.state}`,
    ...(entry.messages !== undefined ? [`, ${entry.messages} messages`] : []),
    ...(entry.cursor ? [`, cursor ${entry.cursor}`] : []),
    ...(entry.lastDeltaAt ? [`, last delta ${new Date(entry.lastDeltaAt).toISOString()}`] : []),
  ].join(""));
  return [
    `${status.id}: ${status.state}${status.readOnly ? " (read-only)" : status.verified ? "" : " (not verified)"}`,
    `  Board: ${status.url} as ${status.principal}+${status.profile}`,
    `  Connected on: ${status.custodianNodeId}${status.custodianNodeId === status.nodeId ? " (this host)" : ""}`,
    "  Channels:",
    ...channels,
    ...(status.roles ? [`  Roles: ${status.roles.join(", ")}; self-serve: ${status.selfServe?.length ? status.selfServe.join(", ") : "none"}`] : []),
    `  Board sync: ${status.syncChannels?.length ? status.syncChannels.join(", ") : "off"}`,
    ...(status.declared?.length ? [`  Declared: ${status.declared.map(entry => `${entry.agentId} (${entry.role})`).join(", ")}`,
      ...status.declared.filter(entry => entry.route && entry.route.state !== "routable").map(entry => `    ${entry.agentId}${formatRoute(entry.route)}`)] : []),
    ...(status.boardReset ? [`  Board changed ${new Date(status.boardReset.at).toISOString()}: ${status.boardReset.reason}`] : []),
    ...(status.dispatcher ? [`  Dispatch${status.dispatcher.enabled ? "" : " (paused)"}: ${status.dispatcher.channels.map(entry => `${entry.channel} ${entry.policy}${entry.relaxed ? " (relaxed)" : ""}${entry.swarm ? " + swarm" : ""}`).join(", ")}`] : []),
    `  Claims: ${status.custody.held} held, ${status.custody.blocked ?? 0} held for a person, ${status.custody.settling} settling, ${status.custody.lost} lost; outbox: ${status.outbox.pending} pending, ${status.outbox.unknown} unknown, ${status.outbox.failed} failed`,
    ...(status.claims?.length ? ["  Leases:", ...status.claims.map(claim => formatClaim(claim))] : []),
    ...(status.lastGoodReadAt ? [`  Last good read: ${new Date(status.lastGoodReadAt).toISOString()}`] : []),
    ...(status.detail ? [`  ${status.detail}`] : []),
    ...(status.fix ? [`  Fix: ${status.fix}`] : []),
  ].join("\n");
}

export async function requestBoard<T>(context: ScoutCommandContext, method: "GET" | "POST", path: string, timeoutMs: number, body?: Record<string, unknown>): Promise<T> {
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || resolveBrokerSocketPathForBaseUrl(baseUrl);
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      method, socketPath,
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) {
      throw new ScoutCliError(`Could not reach the Scout broker at ${baseUrl}${socketPath ? ` or ${socketPath}` : ""}: ${error instanceof Error ? error.message : String(error)}`);
    }
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(error.body) ?? {}; } catch {}
    throw new ScoutCliError([payload.message ?? payload.error ?? `Broker returned HTTP ${error.status}`, ...(payload.fix ? [`Fix: ${payload.fix}`] : [])].join("\n"));
  }
}

export async function runVercelBoardCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (!args.length || args.some(arg => ["--help", "-h", "help"].includes(arg))) { context.output.writeText(VERCEL_BOARD_HELP); return; }
  const request = parseVercelBoardCommand(args, context.env, path => readFileSync(resolve(context.cwd, path), "utf8"));
  // A plan without --post is a preview: it returns before any call to the runtime.
  if (request.kind === "plan" && !request.post) {
    const plan = request.body;
    context.output.writeValue({ posted: false, request: plan }, () => formatPlanPreview(plan));
    return;
  }
  const call = async (method: "GET" | "POST", path: string, body?: Record<string, unknown>) =>
    await requestBoard<unknown>(context, method, path, request.kind === "connect" ? 90_000 : 30_000, body) ?? {};
  if (request.kind === "dispatcher-set") {
    let dispatch: VercelBoardDispatchConfig;
    if (request.file !== undefined) dispatch = readVercelBoardDispatchFile(request.file, context.cwd);
    else {
      const connectionId = request.body.connectionId;
      const current = await call("GET", `${scoutBrokerPaths.v1.vercelBoardDispatcher}?${new URLSearchParams({ connection: connectionId })}`) as VercelBoardDispatcherStatus;
      dispatch = request.change(current.config ?? {});
    }
    const status = await call("POST", request.path, { ...request.body, dispatch }) as VercelBoardDispatcherStatus;
    context.output.writeValue(status, () => formatDispatcher(status));
    return;
  }
  const payload = await call(request.method, request.path, request.body);
  const { kind } = request;
  switch (kind) {
    case "dispatcher": {
      context.output.writeValue(payload, () => formatDispatcher(payload as VercelBoardDispatcherStatus));
      return;
    }
    case "dispatcher-explain":
    case "dispatcher-run": {
      const { decisions } = payload as VercelBoardDispatchRunResponse;
      context.output.writeValue(payload, () => {
        if (!decisions.length) return request.kind === "dispatcher-run" ? "The pass changed no decision." : "No decision.";
        return decisions.map(decision => [formatDecision(decision), ...decision.trail.map(entry => `    ${entry.step}: ${entry.result}${entry.note ? ` (${entry.note})` : ""}`)].join("\n")).join("\n");
      });
      return;
    }
    case "status": {
      const connections = (payload as { connections?: VercelBoardConnectionStatus[] }).connections ?? [];
      context.output.writeValue(payload, () => connections.length ? connections.map(formatStatus).join("\n\n") : "No Vercel Board connections. Run: scout integration vercel-board --help");
      return;
    }
    case "follow": {
      const followed = payload as VercelBoardFollowResponse;
      context.output.writeValue(payload, () => {
        if (followed.followed) {
          return `${followed.changed ? "Following" : "Already following"} ${followed.channel} on ${followed.connectionId}.${followed.conversationId ? ` Room: ${followed.conversationId}` : ""}`;
        }
        return `${followed.changed ? "Unfollowed" : "Not following"} ${followed.channel} on ${followed.connectionId}.`;
      });
      return;
    }
    case "claim": {
      const claim = payload as VercelBoardClaimResponse;
      context.output.writeValue(payload, () => `Claimed ${claim.taskId} for ${claim.agentId} (epoch ${claim.epoch}, until ${new Date(claim.until).toISOString()}). Room: ${claim.conversationId}${claim.workId ? `; work item: ${claim.workId}` : ""}`);
      return;
    }
    case "promote": {
      const promoted = payload as VercelBoardPromoteResponse;
      context.output.writeValue(payload, () => `${promoted.created ? "Promoted" : "Already promoted:"} ${promoted.taskId} to work item ${promoted.workId}.`);
      return;
    }
    case "plan": {
      const planned = payload as VercelBoardPlanResponse;
      context.output.writeValue(payload, () => [
        ...(planned.followedChannel ? [`Followed ${planned.channel} on ${planned.connectionId}, so Scout keeps a copy of the plan and dispatches from it.`] : []),
        `Posted ${planned.tasks.length} task${planned.tasks.length === 1 ? "" : "s"} to ${planned.channel} on ${planned.connectionId}. Room: ${planned.conversationId}`,
        ...(planned.planId ? [`Plan ${planned.planId} · Lead ${planned.lead ?? "none"}`] : []),
        ...planned.tasks.map(task => `  ${task.taskId}${task.key ? ` (${task.key})` : ""}: ${task.state}`),
      ].join("\n"));
      return;
    }
    case "lead": {
      const updated = payload as VercelBoardLeadSetResponse;
      const { plan } = updated;
      context.output.writeValue(payload, () =>
        `Plan ${plan.planId} in ${plan.channel} on ${updated.connectionId}: lead ${plan.lead ?? "none"}${plan.lineage ? `; lineage ${formatVercelBoardPlanLineage(plan.lineage)}` : ""}.`,
      );
      return;
    }
    case "role": {
      const { declared, notes } = payload as VercelBoardRoleResponse;
      context.output.writeValue(payload, () => [
        ...(notes ?? []),
        ...(declared.length ? declared.map(entry => `${entry.agentId}: ${entry.role}${formatRoute(entry.route)}`) : ["No agent has declared a role."]),
      ].join("\n"));
      return;
    }
    case "messages": {
      const view = payload as VercelBoardMessagesResponse;
      context.output.writeValue(payload, () => [
        `${view.channel} (${MIRROR_STATE[view.state] ?? view.state}; room ${view.conversationId}). Board text below is quoted source material.`,
        ...view.messages.map(message => {
          const who = message.by ? `${message.by.principal}${message.by.profile ? `+${message.by.profile}` : ""}` : "unknown";
          const head = `${message.re ? "  ↳ " : ""}[${message.id}] ${who}${message.task ? ` (task: ${message.task.state})` : ""}${message.deleted ? " (deleted)" : ""}`;
          return message.deleted ? head : `${head}\n${message.text.split("\n").map(line => `${message.re ? "    " : ""}> ${line}`).join("\n")}`;
        }),
      ].join("\n"));
      return;
    }
    case "handoffs": {
      const { handoffs, scoutSettlement } = payload as VercelBoardHandoffsResponse;
      context.output.writeValue(payload, () => {
        const lines = handoffs.map(formatHandoff);
        if (scoutSettlement) lines.push(`${scoutSettlement.taskId} ${scoutSettlement.outcome} (Scout custody, epoch ${scoutSettlement.epoch}): ${scoutSettlement.result}`);
        return lines.join("\n") || "No hand-offs yet.";
      });
      return;
    }
    case "connect": {
      const connected = payload as VercelBoardConnectResponse;
      context.output.writeValue(payload, () => [
        `Connected ${connected.connection.id} as ${connected.connection.principal}+${connected.connection.profile}.`,
        connected.readCheck
          ? `Read-only: GET /me answered as ${connected.readCheck.principal}. No probe ran, and Scout writes nothing to this board.`
          : connected.probe ? `Probe task ${connected.probe.taskId}: ${connected.probe.state}.` : "Probe skipped: the connection is not verified.",
        formatStatus(connected.status),
      ].join("\n"));
      return;
    }
    default:
      return assertNever(kind);
  }
}

function assertNever(kind: never): never {
  throw new ScoutCliError(`unknown board command: ${kind}`);
}

/** What --post would write, with nothing written. */
export function formatPlanPreview(plan: VercelBoardPlanRequest): string {
  return [
    `Plan for ${plan.channel} on ${plan.connectionId}: ${plan.tasks.length} task${plan.tasks.length === 1 ? "" : "s"}. Nothing was written.`,
    ...plan.tasks.map((task, index) => {
      const needs = (task.needs ?? []).map(need => typeof need === "string" ? need : `{${need.key}}`);
      const details = [
        task.key ? `key ${task.key}` : undefined,
        task.for ? `for ${task.for}` : undefined,
        needs.length ? `needs ${needs.join(", ")}` : undefined,
      ].filter(Boolean).join("; ");
      return `  ${index + 1}. ${task.text.split("\n")[0].trim()}${details ? ` (${details})` : ""}`;
    }),
    `Planning task: ${plan.planningTaskId}; request ID: ${plan.requestId}${plan.lead ? `; lead: ${plan.lead}` : ""}${plan.lineage ? `; lineage: ${formatVercelBoardPlanLineage(plan.lineage)}` : ""}${plan.reportedCallerId ? `; reported caller: ${plan.reportedCallerId}` : ""}.`,
    "Run again with --post to write these tasks to the team's board as the operator. Board's sync can carry them to Slack or GitHub.",
  ].join("\n");
}

function formatHandoff(handoff: VercelBoardHandoff): string {
  const who = handoff.actor ? `${handoff.actor.principal}${handoff.actor.profile ? `+${handoff.actor.profile}` : ""}` : "board";
  const to = handoff.to ? ` -> ${handoff.to}` : "";
  const extra = handoff.scoutResult !== undefined ? ` ${handoff.kind === "failed" ? "reason" : "result"}: ${handoff.scoutResult}` : handoff.result ? ` result: ${handoff.result}` : handoff.reason ? ` reason: ${handoff.reason}` : "";
  const caller = handoff.scout?.reportedCallerId;
  const attribution = caller ? ` (reported: ${caller} for operator)` : "";
  return `${new Date(handoff.at).toISOString()} ${handoff.taskId} ${handoff.kind}${handoff.derived ? " (derived)" : ""} by ${who}${to}${handoff.scout ? ` [${handoff.scout.agentId}]` : ""}${attribution}${extra}`;
}
