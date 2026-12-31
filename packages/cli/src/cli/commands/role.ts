import type { ScoutCommandContext } from "../context.ts";
import { required, ScoutCliError } from "../errors.ts";
import { resolve } from "node:path";
import { SCOUT_WATCHER_ROLE_ID, type WatchStatus } from "@openscout/protocol";
import { formatWatch, watchRequestFromFlags, type WatchFlags } from "../../lib/watch-flags.ts";
import { WATCH_REQUEST_TIMEOUT_MS, assignWatcher, requestRoleJson, type WatcherAssignment } from "../role-requests.ts";

const HELP_FLAGS = new Set(["--help", "-h", "help"]);

type RoleCommand =
  | { command: "help" }
  | { command: "catalog"; json: boolean }
  | {
      command: "list";
      agentId?: string;
      missionId?: string;
      roleId?: string;
      activeOnly: boolean;
      json: boolean;
    }
  | {
      command: "assign";
      roleId: string;
      /** Optional for a watcher, which runs in sessions of its own. */
      agentId?: string;
      watch?: WatchFlags;
      scope: "mission" | "agent" | "project";
      missionId?: string;
      projectRoot?: string;
      assignedById: string;
      allowMultiple: boolean;
      json: boolean;
    }
  | {
      command: "revoke";
      assignmentId: string;
      revokedById: string;
      json: boolean;
    }
  | { command: "slots"; roleId: string; json: boolean }
  | { command: "run"; assignmentId: string; ifChanged: boolean; json: boolean }
  | {
      command: "log";
      missionId: string;
      limit?: number;
      json: boolean;
    }
  | {
      command: "log-append";
      missionId: string;
      actorId: string;
      kind: string;
      intent: string;
      status: string;
      checkpoint?: string;
      note?: string;
      projectRoot?: string;
      json: boolean;
    };

export function renderRoleCommandHelp(): string {
  return [
    "Usage: scout role <command> [options]",
    "",
    "Assigned roles (orchestrator, PM, watcher) and mission log.",
    "Only assigned orchestrators write mission logs — no global spam.",
    "",
    "Commands:",
    "  catalog                              List role definitions",
    "  list [--agent <id>] [--mission <id>] [--role <id>] [--all]",
    "  assign --role orchestrator --agent <id> --mission <workId>",
    "  assign --role orchestrator --agent <id> --standing",
    "  assign --role watcher --mission <workId>|--project <root> [--setup <name>]",
    "         [--every <dur>] [--anchor <ref>...] [--path <path>...] [--session fresh|warm]",
    "         [--execution-mode work|workload] [--allow-multiple]",
    "                                       Attach a watcher setup from crew.json (`watcher` is built in)",
    "  slots --role <id> [--json]           What each holder last wrote, and when a watcher looks next",
    "  run <assignmentId> [--if-changed]    Start a pass now",
    "  revoke <assignmentId>",
    "  log <missionId> [--limit N]",
    "  log-append <missionId> --actor <id> --kind progress --intent \"...\" --status \"...\"",
    "             [--project <root>] [--checkpoint ...] [--note ...]",
    "",
    "Examples:",
    "  scout role assign --role orchestrator --agent premotion.main --mission work-abc",
    "  scout role assign --role watcher --project . --every 4h --anchor STORY.md --path src/ui",
    "  scout role assign --role watcher --setup design-watcher --mission work-abc",
    "  scout role log work-abc",
    "  scout role log-append work-abc --actor premotion.main --kind progress \\",
    "    --intent \"Ship unify-send\" --status \"Linking child asks\"",
    "  scout role log-append work-abc --actor premotion.main --project /path/to/repo \\",
    "    --kind progress --intent \"Track\" --status \"Update\"  # project-scoped orchestrator",
  ].join("\n");
}

function takeFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx < 0 ? undefined : flagValue(args, idx, name);
}

function flagValue(args: string[], idx: number, name: string): string {
  const value = args[idx + 1];
  if (!value || value.startsWith("--")) {
    throw new ScoutCliError(`${name} requires a value`);
  }
  return value;
}

function takeFlags(args: string[], name: string): string[] {
  return args.flatMap((arg, index) => arg === name ? [flagValue(args, index, name)] : []);
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

export function parseRoleCommandOptions(args: string[]): RoleCommand {
  if (args.length === 0 || args.some((a) => HELP_FLAGS.has(a))) {
    return { command: "help" };
  }

  const [head, ...rest] = args;
  const json = hasFlag(rest, "--json") || hasFlag(args, "--json");

  switch (head) {
    case "catalog":
      return { command: "catalog", json };
    case "list": {
      return {
        command: "list",
        agentId: takeFlag(rest, "--agent"),
        missionId: takeFlag(rest, "--mission"),
        roleId: takeFlag(rest, "--role"),
        activeOnly: !hasFlag(rest, "--all"),
        json,
      };
    }
    case "assign": {
      const roleId = takeFlag(rest, "--role");
      const agentId = takeFlag(rest, "--agent");
      const watcher = roleId === SCOUT_WATCHER_ROLE_ID;
      if (!roleId || (!agentId && !watcher)) {
        throw new ScoutCliError("role assign requires --role and --agent");
      }
      const watch: WatchFlags = {
        setup: takeFlag(rest, "--setup"),
        every: takeFlag(rest, "--every"),
        session: takeFlag(rest, "--session"),
        executionMode: takeFlag(rest, "--execution-mode"),
        anchors: takeFlags(rest, "--anchor"),
        paths: takeFlags(rest, "--path"),
      };
      if (!watcher && Object.values(watch).some((value) => Array.isArray(value) ? value.length : value)) {
        throw new ScoutCliError("--setup, --every, --anchor, --path, --session and --execution-mode need --role watcher");
      }
      const missionId = takeFlag(rest, "--mission");
      const projectRoot = takeFlag(rest, "--project");
      const standing = hasFlag(rest, "--standing");
      let scope: "mission" | "agent" | "project" = "agent";
      if (missionId) scope = "mission";
      else if (projectRoot) scope = "project";
      else if (standing) scope = "agent";
      else {
        throw new ScoutCliError(
          "role assign requires --mission <workId>, --project <root>, or --standing",
        );
      }
      return {
        command: "assign",
        roleId,
        ...(agentId ? { agentId } : {}),
        ...(watcher ? { watch } : {}),
        scope,
        missionId,
        projectRoot,
        assignedById: takeFlag(rest, "--by") ?? "operator",
        allowMultiple: hasFlag(rest, "--allow-multiple"),
        json,
      };
    }
    case "slots": {
      const roleId = takeFlag(rest, "--role");
      if (!roleId) throw new ScoutCliError("role slots requires --role <id>");
      return { command: "slots", roleId, json };
    }
    case "run": {
      const assignmentId = rest.find((a) => !a.startsWith("--"));
      if (!assignmentId) throw new ScoutCliError("role run requires <assignmentId>");
      return { command: "run", assignmentId, ifChanged: hasFlag(rest, "--if-changed"), json };
    }
    case "revoke": {
      const assignmentId = rest.find((a) => !a.startsWith("--"));
      if (!assignmentId) throw new ScoutCliError("role revoke requires <assignmentId>");
      return {
        command: "revoke",
        assignmentId,
        revokedById: takeFlag(rest, "--by") ?? "operator",
        json,
      };
    }
    case "log": {
      const missionId = rest.find((a) => !a.startsWith("--"));
      if (!missionId) throw new ScoutCliError("role log requires <missionId>");
      const limitRaw = takeFlag(rest, "--limit");
      return {
        command: "log",
        missionId,
        limit: limitRaw ? Number(limitRaw) : undefined,
        json,
      };
    }
    case "log-append": {
      const missionId = rest.find((a) => !a.startsWith("--"));
      if (!missionId) throw new ScoutCliError("role log-append requires <missionId>");
      const actorId = takeFlag(rest, "--actor");
      const kind = takeFlag(rest, "--kind");
      const intent = takeFlag(rest, "--intent");
      const status = takeFlag(rest, "--status");
      if (!actorId || !kind || !intent || !status) {
        throw new ScoutCliError(
          "role log-append requires --actor, --kind, --intent, and --status",
        );
      }
      return {
        command: "log-append",
        missionId,
        actorId,
        kind,
        intent,
        status,
        checkpoint: takeFlag(rest, "--checkpoint"),
        note: takeFlag(rest, "--note"),
        projectRoot: takeFlag(rest, "--project"),
        json,
      };
    }
    default:
      throw new ScoutCliError(`unknown role command: ${head}`);
  }
}

const timeOf = (at: number | null) => at === null ? "never" : new Date(at).toLocaleString();

export async function runRoleCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  const options = parseRoleCommandOptions(args);
  if (options.command === "help") {
    context.output.writeText(renderRoleCommandHelp());
    return;
  }

  if (options.command === "catalog") {
    const data = await requestRoleJson<{ roles: Array<{ id: string; label: string; summary: string }> }>(
      context,
      "/v1/roles/catalog",
    );
    if (options.json) {
      context.output.writeText(JSON.stringify(data, null, 2));
      return;
    }
    for (const role of data.roles) {
      context.output.writeText(`${role.id}\t${role.label}\t${role.summary}`);
    }
    return;
  }

  if (options.command === "list") {
    const params = new URLSearchParams();
    if (options.agentId) params.set("agentId", options.agentId);
    if (options.missionId) params.set("missionId", options.missionId);
    if (options.roleId) params.set("roleId", options.roleId);
    if (!options.activeOnly) params.set("activeOnly", "0");
    const qs = params.toString();
    const data = await requestRoleJson<{ assignments: Array<Record<string, unknown>> }>(
      context,
      `/v1/roles/assignments${qs ? `?${qs}` : ""}`,
    );
    if (options.json) {
      context.output.writeText(JSON.stringify(data, null, 2));
      return;
    }
    if (data.assignments.length === 0) {
      context.output.writeText("No role assignments.");
      return;
    }
    for (const row of data.assignments) {
      const scope = row.scope as { kind?: string; missionId?: string; projectRoot?: string } | undefined;
      const scopeLabel =
        scope?.kind === "mission"
          ? `mission:${scope.missionId}`
          : scope?.kind === "project"
            ? `project:${scope.projectRoot}`
            : "standing";
      context.output.writeText(
        `${row.id}\t${row.roleId}\t${row.agentId}\t${scopeLabel}\t${row.active ? "active" : "revoked"}`,
      );
    }
    return;
  }

  if (options.command === "assign" && options.watch) {
    const projectRoot = options.projectRoot ? resolve(context.cwd, options.projectRoot) : undefined;
    if (options.scope === "agent") throw new ScoutCliError("a watcher needs --mission <workId> or --project <root>");
    const assignment = await assignWatcher(context, {
      watch: watchRequestFromFlags(options.watch, projectRoot ?? context.cwd),
      scope: options.scope === "mission" ? { kind: "mission", missionId: required(options.missionId, "options.missionId") } : { kind: "project", projectRoot: required(projectRoot, "projectRoot") },
      ...(options.scope === "mission" && projectRoot ? { projectRoot } : {}),
      ...(options.agentId ? { agentId: options.agentId } : {}),
      assignedById: options.assignedById,
      allowMultiple: options.allowMultiple,
    });
    context.output.writeText(options.json ? JSON.stringify({ assignment }, null, 2) : [
      `Watching ${assignment.scope.missionId ?? assignment.scope.projectRoot} (${assignment.id})`,
      ...(assignment.metadata?.watch ? [formatWatch(assignment.metadata.watch)] : []),
      `next: scout role slots --role watcher | scout role run ${assignment.id} | scout role revoke ${assignment.id}`,
    ].join("\n"));
    return;
  }

  if (options.command === "slots") {
    const data = await requestRoleJson<{ slots: Array<{
      assignment: WatcherAssignment;
      slot: { sentences: Array<{ text: string; cites: string[] }>; writtenAt?: number } | null;
      behind: boolean | null;
      pass: { flightId: string } | null;
      watch?: WatchStatus;
    }> }>(context, `/v1/roles/slots?roleId=${encodeURIComponent(options.roleId)}`);
    if (options.json) {
      context.output.writeText(JSON.stringify(data, null, 2));
      return;
    }
    if (!data.slots.length) context.output.writeText(`No active ${options.roleId} assignments.`);
    for (const { assignment, slot, pass, watch } of data.slots) {
      const { scope } = assignment;
      context.output.writeText([
        `${assignment.id}  ${assignment.agentId}  ${scope.missionId ?? scope.projectRoot ?? "standing"}${pass ? `  running ${pass.flightId}` : ""}`,
        ...(watch ? [`  last look ${timeOf(watch.lastCheckedAt)} (${watch.lastOutcome ?? "none"}) · next ${timeOf(watch.nextCheckAt)} · ${watch.quietChecks} quiet checks`] : []),
        ...(watch?.held ? [`  held: ${watch.held}`] : []),
        ...(slot?.sentences ?? []).map((sentence) => `  - ${sentence.text} [${sentence.cites.join(", ")}]`),
      ].join("\n"));
    }
    return;
  }

  if (options.command === "run") {
    const result = await requestRoleJson<{ flightId: string | null; started: boolean; behind: boolean }>(
      context,
      `/v1/roles/slots/${encodeURIComponent(options.assignmentId)}/pass`,
      { trigger: "manual", ifChanged: options.ifChanged },
      WATCH_REQUEST_TIMEOUT_MS,
    );
    context.output.writeText(options.json ? JSON.stringify(result, null, 2)
      : result.started ? `Started ${result.flightId}\nnext: scout wait ${result.flightId}`
      : result.flightId ? `Already running: ${result.flightId}` : "Nothing changed since the last look.");
    return;
  }

  if (options.command === "assign") {
    const scope =
      options.scope === "mission"
        ? { kind: "mission" as const, missionId: options.missionId }
        : options.scope === "project"
          ? { kind: "project" as const, projectRoot: options.projectRoot }
          : { kind: "agent" as const };
    const data = await requestRoleJson<{ assignment: Record<string, unknown> }>(
      context,
      "/v1/roles/assignments",
      {
        roleId: options.roleId,
        agentId: options.agentId,
        scope,
        assignedById: options.assignedById,
        enforceSingleHolder: !options.allowMultiple,
        // Older runtimes read only this name.
        enforceSingleOrchestrator: !options.allowMultiple,
      },
    );
    if (options.json) {
      context.output.writeText(JSON.stringify(data, null, 2));
      return;
    }
    context.output.writeText(
      `Assigned ${data.assignment.roleId} → ${data.assignment.agentId} (${data.assignment.id})`,
    );
    return;
  }

  if (options.command === "revoke") {
    const data = await requestRoleJson<{ assignment: Record<string, unknown> }>(
      context,
      `/v1/roles/assignments/${encodeURIComponent(options.assignmentId)}/revoke`,
      { revokedById: options.revokedById },
    );
    if (options.json) {
      context.output.writeText(JSON.stringify(data, null, 2));
      return;
    }
    context.output.writeText(`Revoked ${data.assignment.id}`);
    return;
  }

  if (options.command === "log") {
    const params = new URLSearchParams();
    if (options.limit) params.set("limit", String(options.limit));
    const qs = params.toString();
    const data = await requestRoleJson<{
      missionId: string;
      entries: Array<Record<string, unknown>>;
    }>(
      context,
      `/v1/missions/${encodeURIComponent(options.missionId)}/log${qs ? `?${qs}` : ""}`,
    );
    if (options.json) {
      context.output.writeText(JSON.stringify(data, null, 2));
      return;
    }
    if (data.entries.length === 0) {
      context.output.writeText(`No mission log entries for ${data.missionId}.`);
      return;
    }
    for (const entry of data.entries) {
      context.output.writeText(
        `${entry.seq}\t${entry.kind}\t${entry.intent}\t${entry.status}\t${entry.actorId}`,
      );
    }
    return;
  }

  if (options.command === "log-append") {
    const data = await requestRoleJson<{ entry: Record<string, unknown> }>(
      context,
      `/v1/missions/${encodeURIComponent(options.missionId)}/log`,
      {
        actorId: options.actorId,
        kind: options.kind,
        intent: options.intent,
        status: options.status,
        checkpoint: options.checkpoint,
        note: options.note,
        projectRoot: options.projectRoot,
      },
    );
    if (options.json) {
      context.output.writeText(JSON.stringify(data, null, 2));
      return;
    }
    context.output.writeText(
      `Logged seq=${data.entry.seq} ${data.entry.kind}: ${data.entry.status}`,
    );
  }
}
