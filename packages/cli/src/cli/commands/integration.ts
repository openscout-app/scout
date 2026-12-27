import { parseArgs } from "node:util";
import { resolve } from "node:path";
import type { SlackSetupReceipt } from "@openscout/protocol";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { requestBrokerJson } from "../../lib/core/broker/request.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import { VERCEL_BOARD_HELP, runVercelBoardCommand } from "./vercel-board.ts";
import { runIntegrationsStatusCommand } from "../integrations-status-wiring.ts";

export const INTEGRATION_HELP = [
  "scout integrations status [--category ade|bridge] [--id <slug>] [--json]",
  "scout integration rex start --harness claude|codex [--project <path>] [--name <title>] [--session <rex-session-id>]",
  "scout integration rex status [--session <rex-session-id>] [--block <rex-block-id>]",
  "Inside Rex, --session defaults to REX_SESSION. Start returns a Scout agent ID and exact Rex window and block IDs.",
  "Status lists the session windows. Add --block to read the foreground process, exit, and program-reported status.",
  "scout integration setup slack --project <path> [--agent <id>] [--name <name>] [--workspace <team-id>] [--idempotency-key <key>]",
  "scout integration status <operation>",
  "scout integration rebind <operation> --if-revision <n> --project <path> [--agent <id>]",
  "scout integration verify <operation> --if-revision <n>",
  "scout integration start|pause|disconnect <operation> --if-revision <n>",
  "scout integration manifest <operation> --json",
  "scout integration credentials|rotate-credentials <operation> --if-revision <n> --app-token-key <entry> --bot-token-key <entry> --allowed-users U123 [--allowed-channels C123,C456] [--credential-backend secret_cli|private_file]",
  "scout integration resume <operation> --if-revision <n> --workspace <team-id>",
  "scout integration resume <operation> --if-revision <n> --confirm-workspace-authority",
  "scout integration resume <operation> --if-revision <n> --app <app-id>",
  "scout integration connect|follow|status|claim|promote|plan|lead|role|messages|handoffs|dispatcher vercel-board ...   (see scout integration vercel-board --help)",
  "",
  "Local host setup. Uses an existing registered project agent; does not create or install a Slack app.",
  "Authority confirmation records the human operator's confirmation; agents must not infer it.",
  "Never pass credentials here. Status reports the next setup action, not a connected integration.",
].join("\n");

export function parseIntegrationCommand(args: string[], cwd: string, env = process.env): { path: string; body?: unknown } {
  const [command, target, ...rest] = args;
  if (command === "rex") {
    if (target !== "start" && target !== "status") throw new ScoutCliError("Use scout integration rex start or status.");
    const sessionOption = { session: { type: "string" } } as const;
    const selectSession = (explicit?: string) => {
      const id = explicit ?? env.REX_SESSION;
      if (!id) throw new ScoutCliError("Outside Rex, pass --session with a full Rex session ID.");
      return id;
    };
    if (target === "status") {
      const { values } = parseArgs({ args: rest, options: { ...sessionOption, block: { type: "string" } } });
      return { path: "/v1/integrations/rex/status", body: { sessionId: selectSession(values.session), blockId: values.block } };
    }
    const { values } = parseArgs({ args: rest, options: {
      ...sessionOption, harness: { type: "string" }, name: { type: "string" }, project: { type: "string" },
    } });
    const sessionId = selectSession(values.session);
    if (values.harness !== "claude" && values.harness !== "codex") throw new ScoutCliError("Choose --harness claude or codex.");
    return { path: "/v1/integrations/rex/start", body: {
      sessionId, harness: values.harness, name: values.name, projectPath: resolve(cwd, values.project ?? "."),
    } };
  }
  const allowed = command === "setup"
    ? ["--project", "--agent", "--name", "--workspace", "--idempotency-key"]
    : command === "rebind" ? ["--if-revision", "--project", "--agent"]
    : ["start", "pause", "disconnect", "verify"].includes(command ?? "") ? ["--if-revision"]
    : ["credentials", "rotate-credentials"].includes(command ?? "") ? ["--if-revision", "--app-token-key", "--bot-token-key", "--allowed-users", "--allowed-channels", "--credential-backend"]
    : command === "resume" ? ["--if-revision", "--workspace", "--app", "--confirm-workspace-authority"] : [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (!allowed.includes(flag) || flags[flag] !== undefined) throw new ScoutCliError("Unknown or duplicate integration option. Use scout integration --help.");
    if (flag === "--confirm-workspace-authority") { flags[flag] = true; continue; }
    const value = rest[++i];
    if (!value || value.startsWith("--")) throw new ScoutCliError(`${flag} requires a value`);
    flags[flag] = value;
  }
  if (command === "setup" && target === "slack") {
    return { path: "/v1/integrations/setup", body: {
      provider: "slack", mode: "project_agent", projectPath: resolve(cwd, flags["--project"] as string ?? "."),
      ...(flags["--agent"] ? { agentId: flags["--agent"] } : {}),
      ...(flags["--name"] ? { displayName: flags["--name"] } : {}),
      ...(flags["--workspace"] ? { workspaceId: flags["--workspace"] } : {}),
      ...(flags["--idempotency-key"] ? { idempotencyKey: flags["--idempotency-key"] } : {}),
    } };
  }
  if (!target || target.startsWith("--")) throw new ScoutCliError("An integration operation ID is required.");
  const path = `/v1/integrations/setup/${encodeURIComponent(target)}`;
  if (command === "rebind") {
    const expectedRevision = Number(flags["--if-revision"]);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !flags["--project"]) throw new ScoutCliError("Rebinding requires --project and the latest --if-revision.");
    return { path: `${path}/rebind`, body: { expectedRevision, projectPath: resolve(cwd, String(flags["--project"])), ...(flags["--agent"] ? { agentId: flags["--agent"] } : {}) } };
  }
  if (command === "status") return { path };
  if (command === "manifest") return { path: `${path}/manifest` };
  if (["start", "pause", "disconnect", "verify"].includes(command ?? "")) {
    const expectedRevision = Number(flags["--if-revision"]);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ScoutCliError("--if-revision must be a positive integer from the latest status.");
    return command === "verify" ? { path: `${path}/verify`, body: { expectedRevision } } : { path: `${path}/lifecycle`, body: { action: command, expectedRevision } };
  }
  if (command === "credentials" || command === "rotate-credentials") {
    const expectedRevision = Number(flags["--if-revision"]);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ScoutCliError("--if-revision must be a positive integer from the latest status.");
    if (!flags["--app-token-key"] || !flags["--bot-token-key"] || !flags["--allowed-users"]) throw new ScoutCliError("Credential attachment requires two local entry names and an explicit allowed-user list. Use secret set <entry> for hidden token input first.");
    if (flags["--credential-backend"] && !["secret_cli", "private_file"].includes(String(flags["--credential-backend"]))) throw new ScoutCliError("Unknown credential backend.");
    return { path: `${path}/credentials`, body: {
      expectedRevision, ...(command === "rotate-credentials" ? { rotate: true } : {}), reference: { backend: flags["--credential-backend"] ?? "secret_cli", appTokenKey: flags["--app-token-key"], botTokenKey: flags["--bot-token-key"] },
      allowedUserIds: String(flags["--allowed-users"]).split(","), allowedChannelIds: flags["--allowed-channels"] ? String(flags["--allowed-channels"]).split(",") : [],
    } };
  }
  if (command === "resume") {
    const expectedRevision = Number(flags["--if-revision"]);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new ScoutCliError("--if-revision must be a positive integer from the latest status.");
    const actions = [flags["--workspace"], flags["--confirm-workspace-authority"], flags["--app"]].filter(Boolean);
    if (actions.length !== 1) throw new ScoutCliError("Choose exactly one resume action: --workspace, --confirm-workspace-authority, or --app.");
    const body = flags["--workspace"] ? { action: "choose_workspace", workspaceId: flags["--workspace"] }
      : flags["--app"] ? { action: "register_app", appId: flags["--app"] } : { action: "confirm_authority" };
    return { path: `${path}/resume`, body: { ...body, expectedRevision } };
  }
  throw new ScoutCliError("Unknown integration command. Use scout integration --help.");
}

export const VERCEL_BOARD_VERBS = new Set(["connect", "follow", "status", "claim", "promote", "plan", "lead", "role", "messages", "handoffs", "dispatcher"]);

export async function runIntegrationCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args[0] === "list" || (args[0] === "status" && (!args[1] || args[1].startsWith("--")))) {
    await runIntegrationsStatusCommand(context, args.slice(1));
    return;
  }
  if (args[0] === "vercel-board") { context.output.writeText(VERCEL_BOARD_HELP); return; }
  if (args[1] === "vercel-board" && VERCEL_BOARD_VERBS.has(args[0] ?? "")) {
    await runVercelBoardCommand(context, [args[0]!, ...args.slice(2)]);
    return;
  }
  if (!args.length || args.some((arg) => ["--help", "-h", "help"].includes(arg))) { context.output.writeText(INTEGRATION_HELP); return; }
  const request = parseIntegrationCommand(args, context.cwd, context.env);
  const payload = await requestBrokerJson<SlackSetupReceipt>(resolveScoutBrokerUrl(context.env), request.path, {
    method: request.body ? "POST" : "GET",
    ...(request.body ? { body: JSON.stringify(request.body) } : {}),
    signal: AbortSignal.timeout(["credentials", "rotate-credentials"].includes(args[0] ?? "") ? 75_000 : 15_000),
  }, {
    env: context.env,
    fallbackPrefix: "Broker returned",
    errorClass: "cli",
  });
  if (["manifest", "t3", "rex"].includes(args[0] ?? "")) { context.output.writeValue(payload, value => JSON.stringify(value, null, 2)); return; }
  context.output.writeValue(payload, (receipt) => [
    `${receipt.operation.displayName}: ${receipt.operation.state} (${receipt.readiness})`,
    `Operation: ${receipt.operation.id}; revision: ${receipt.operation.revision}`,
    `Project: ${receipt.operation.binding.projectPath}`,
    `Next: ${receipt.nextAction.title}`,
    ...(receipt.eventQueue ? [`Slack event queue: ${receipt.eventQueue.pending} pending; ${receipt.eventQueue.retrying} awaiting retry.`] : []),
  ].join("\n"));
}
