import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import {
  checkCodexCloudAuth,
  CodexCloudPuller,
  connectClaudeCode,
  connectManagedAgents,
  disconnectClaudeCode,
  HubCollectorService,
  HubRecipient,
  HubInboxClient,
  isValidCodexCloudLabel,
  isValidManagedAgentsLabel,
  loadCodexCloudConfig,
  loadManagedAgentsConfig,
  ManagedAgentsPuller,
  readCodexCloudStatus,
  readManagedAgentsStatus,
  removeCodexCloudConfig,
  removeManagedAgentsConfig,
  resolveCodexCloudMirrorRoot,
  resolveManagedAgentsMirrorRoot,
  saveCodexCloudConfig,
  loadHubConfig,
  loadHubIdentity,
  loadOrCreateHubIdentity,
  newHubToken,
  normalizeInboxUrl,
  resolveHubClaudeMirrorRoot,
  resolveHubHome,
  saveHubConfig,
  type HubConfig,
  type HubCollectSummary,
} from "@openscout/runtime/hub";
import {
  defaultConsentItems,
  installSessionHubHooks,
  isLocalHubIngestSocketReady,
  loadSessionHubConfig,
  normalizeSessionHubUrl,
  removeSessionHubConfig,
  defaultSessionHubHostLabel,
  resolveDefaultSessionHubHostIdentity,
  resolveSessionHubConfigPath,
  resolveSessionHubCredential,
  resolveSessionHubSocketPath,
  resolveSessionHubSpoolDir,
  saveSessionHubConfig,
  SessionHubRunner,
  type HubHookInstallTarget,
} from "@openscout/runtime/session-hub";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { createScoutOutput } from "../output.ts";

type HubCommand = "status" | "init" | "connect" | "disconnect" | "collect" | "join" | "leave" | "hooks" | "runner";
type HubOptions = {
  command: HubCommand;
  subcommand?: string;
  target?: string;
  path?: string;
  url?: string;
  space?: string;
  inbox?: string;
  label?: string;
  harness?: HubHookInstallTarget;
  project?: string;
  readToken?: string;
  writeToken?: string;
  apiKeyEnv?: string;
  baseUrl?: string;
  sinceDays?: string;
  envId?: string;
  shadowRefs: boolean;
  accept: boolean;
  dryRun: boolean;
  once: boolean;
  json: boolean;
  help: boolean;
};

export function renderHubCommandHelp(): string {
  return [
    "Usage:",
    "  scout hub mailbox pending | ack <event-id>  (set OPENSCOUT_HUB_SUBSCRIPTION, JSON output)",
    "  scout hub join <url> [--space <id>] [--label <name>] [--shadow-refs] [--accept]",
    "  scout hub status [--json]",
    "  scout hub leave",
    "  scout hub runner [--once] [--json]",
    "  scout hub hooks install [--harness claude|codex|all] [--project <dir>] [--dry-run]",
    "  scout hub init --inbox <url> [--read-token <t> --write-token <t>]",
    "  scout hub connect claude-code [<repo>] [--label <name>]",
    "  scout hub connect managed-agents [--label <name>] [--api-key-env <VAR>] [--since-days <n>]",
    "  scout hub connect codex-cloud [--env <ENV_ID>] [--label <name>]",
    "  scout hub disconnect claude-code [<repo>]",
    "  scout hub disconnect managed-agents",
    "  scout hub disconnect codex-cloud",
    "  scout hub collect",
    "",
    "Session Hub (join / status / leave / runner / hooks install):",
    "  Streams opt-in local Claude Code and Codex session events and allowlisted",
    "  artifacts to a remote Session Hub over an outbound WebSocket runner.",
    "",
    "  join          Enroll this host with a Session Hub URL (requires --accept).",
    "  runner        Stream hook events in the foreground; --once drains queued hooks and exits.",
    "                Read-only: it refuses turns, approvals and cancels sent from the Hub.",
    "  leave         Disable and remove local Session Hub enrollment.",
    "  hooks install Non-destructively install `scout hook ingest` hooks into",
    "                Claude Code settings.json and/or Codex hooks.json.",
    "  status        Show Session Hub enrollment, credential, socket readiness,",
    "                sealed inbox, and mirrored cloud sessions.",
    "",
    "Cloud Inbox (init / connect / disconnect / collect):",
    "  Brings agent sessions running in a vendor cloud into this runtime via a",
    "  sealed inbox or Managed Agents API.",
  ].join("\n");
}

function normalizeInstallHarness(raw: string): HubHookInstallTarget {
  const lower = raw.trim().toLowerCase();
  if (lower === "claude" || lower === "claude-code") return "claude";
  if (lower === "codex") return "codex";
  if (lower === "all") return "all";
  throw new ScoutCliError(`Unknown --harness value: ${raw} (expected claude, codex, or all)`);
}

export function parseHubCommandOptions(args: string[]): HubOptions {
  const result: HubOptions = {
    command: "status",
    shadowRefs: false,
    accept: false,
    dryRun: false,
    once: false,
    json: false,
    help: false,
  };
  const positional: string[] = [];
  const valueFlags: Record<string, keyof HubOptions> = {
    "--inbox": "inbox",
    "--label": "label",
    "--space": "space",
    "--project": "project",
    "--read-token": "readToken",
    "--write-token": "writeToken",
    "--api-key-env": "apiKeyEnv",
    "--base-url": "baseUrl",
    "--since-days": "sinceDays",
    "--env": "envId",
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h" || arg === "help") return { ...result, help: true };
    if (arg === "--once") { result.once = true; continue; }
    if (arg === "--json") { result.json = true; continue; }
    if (arg === "--shadow-refs") { result.shadowRefs = true; continue; }
    if (arg === "--accept") { result.accept = true; continue; }
    if (arg === "--dry-run") { result.dryRun = true; continue; }
    const [flag, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, undefined];
    if (flag === "--harness") {
      const value = inline ?? args[++index];
      if (!value) throw new ScoutCliError("--harness needs a value (claude, codex, or all)");
      result.harness = normalizeInstallHarness(value);
      continue;
    }
    const key = valueFlags[flag];
    if (key) {
      const value = inline ?? args[++index];
      if (!value) throw new ScoutCliError(`${flag} needs a value`);
      (result as Record<string, unknown>)[key] = value;
      continue;
    }
    if (arg.startsWith("-")) throw new ScoutCliError(`Unknown hub option: ${arg}`);
    positional.push(arg);
  }
  const command = (positional.shift() ?? "status") as HubCommand;
  if (!["status", "init", "connect", "disconnect", "collect", "join", "leave", "hooks", "runner"].includes(command)) {
    throw new ScoutCliError(`Unknown hub command: ${command}`);
  }
  result.command = command;
  if (result.once && command !== "runner") throw new ScoutCliError("--once requires scout hub runner");
  if (command === "join") {
    const url = positional.shift();
    if (!url) throw new ScoutCliError("scout hub join requires a Hub URL: scout hub join <url> [--space <id>] [--accept]");
    result.url = url;
  } else if (command === "hooks") {
    const subcommand = positional.shift();
    if (subcommand !== "install") {
      throw new ScoutCliError("scout hub hooks supports: scout hub hooks install [--harness claude|codex|all] [--project <dir>] [--dry-run]");
    }
    result.subcommand = subcommand;
  } else if (command === "connect" || command === "disconnect") {
    const target = positional.shift();
    if (target !== "claude-code" && target !== "managed-agents" && target !== "codex-cloud") {
      throw new ScoutCliError(`scout hub ${command} needs a platform: claude-code, managed-agents, or codex-cloud`);
    }
    result.target = target;
    if (target === "claude-code") result.path = positional.shift();
  }
  if (positional.length > 0) throw new ScoutCliError(`Unexpected argument: ${positional[0]}`);
  if ((result.readToken && !result.writeToken) || (!result.readToken && result.writeToken)) {
    throw new ScoutCliError("Pass both --read-token and --write-token, or neither.");
  }
  return result;
}

function requireConfig(): HubConfig {
  const config = loadHubConfig();
  if (!config) throw new ScoutCliError("Scout Hub is not set up on this runtime. Run `scout hub init --inbox <url>` first.");
  return config;
}

async function runJoin(options: HubOptions, env: Record<string, string | undefined>): Promise<{ value: Record<string, unknown>; text: string }> {
  let hubUrl: string;
  try {
    hubUrl = normalizeSessionHubUrl(options.url ?? "");
  } catch (error) {
    throw new ScoutCliError(error instanceof Error ? error.message : String(error));
  }

  const acceptedItems = defaultConsentItems(options.shadowRefs);
  const spaceId = options.space?.trim() || "default";
  const hostLabel = options.label?.trim() || defaultSessionHubHostLabel();

  if (!options.accept) {
    const lines = [
      `Session Hub opt-in required before enrolling with ${hubUrl}:`,
      `  Space:      ${spaceId}`,
      `  Host label: ${hostLabel}`,
      `  Will share: ${acceptedItems.join(", ")}`,
      "  Excluded:   .env*, *.pem, *.key, *.p12, *credential*, *secret*, .ssh/, node_modules/, .git/, .gitignore matches",
      "",
      "Re-run with --accept to confirm opt-in and save enrollment:",
      `  scout hub join ${hubUrl} --space ${spaceId}${options.label ? ` --label ${hostLabel}` : ""}${options.shadowRefs ? " --shadow-refs" : ""} --accept`,
    ];
    return {
      value: {
        enrolled: false,
        consentRequired: true,
        hubUrl,
        spaceId,
        hostLabel,
        shadowRefs: options.shadowRefs,
        requiredItems: acceptedItems,
      },
      text: lines.join("\n"),
    };
  }

  const saved = saveSessionHubConfig(
    {
      hubUrl,
      spaceId,
      hostId: resolveDefaultSessionHubHostIdentity({ env }).hostId,
      hostLabel,
      enabled: true,
      shadowRefs: options.shadowRefs,
      consentAcceptedAt: new Date().toISOString(),
      acceptedItems,
    },
    { env },
  );

  const credential = await resolveSessionHubCredential({ env });
  const configPath = resolveSessionHubConfigPath({ env });
  const socketPath = resolveSessionHubSocketPath({ env });
  const socketReady = await isLocalHubIngestSocketReady(socketPath);

  const lines = [
    `Joined Session Hub at ${saved.hubUrl} (space "${saved.spaceId}", host "${saved.hostLabel}").`,
    `Config:     ${configPath}`,
    `Credential: ${credential ? `ready (${credential.source})` : "missing — run `scout mesh bridge connect` or set OPENSCOUT_HUB_TOKEN"}`,
    `Runner:     ${socketReady ? `listening (${socketPath})` : `not listening yet (hooks will spool until runner starts)`}`,
    `Shadow ref: ${saved.shadowRefs ? "enabled" : "disabled"}`,
    "",
    "Next: scout hub hooks install --harness all",
  ];

  return {
    value: {
      enrolled: true,
      configPath,
      hubUrl: saved.hubUrl,
      spaceId: saved.spaceId,
      hostId: saved.hostId,
      hostLabel: saved.hostLabel,
      enabled: saved.enabled,
      shadowRefs: saved.shadowRefs,
      consentAcceptedAt: saved.consentAcceptedAt,
      acceptedItems: saved.acceptedItems,
      credentialAvailable: Boolean(credential),
      credentialSource: credential?.source ?? null,
      socketPath,
      socketReady,
    },
    text: lines.join("\n"),
  };
}

async function runRunner(context: ScoutCommandContext, options: HubOptions): Promise<void> {
  const { env } = context;
  const config = loadSessionHubConfig({ env });
  if (!config?.enabled) {
    throw new ScoutCliError("Session Hub enrollment is missing or disabled. Run `scout hub join <url> --accept`.");
  }
  const credential = await resolveSessionHubCredential({ env });
  if (!credential) {
    throw new ScoutCliError("Session Hub credential is missing. Set OPENSCOUT_HUB_TOKEN or run `scout mesh bridge connect`.");
  }

  const { token } = credential;
  const { hubUrl, hostId, hostLabel, spaceId, shadowRefs } = config;
  const socketPath = resolveSessionHubSocketPath({ env });
  // No `onCommand`: this process only sees one-way hook events. It holds no channel
  // into the session it reports, so it cannot send a turn, answer a permission
  // prompt, or cancel. The runner declares that to the Hub instead of accepting work.
  const runner = new SessionHubRunner({
    hubUrl,
    token,
    hostId,
    hostLabel,
    ownerId: config.ownerId ?? hostId,
    spaceId,
    shadowRefs,
    socketPath,
    spoolDir: resolveSessionHubSpoolDir({ env }),
    onError: (error, source) => context.stderr(redact(`Session Hub runner${source ? ` (${source})` : ""}: ${error.message}`)),
  });

  function redact(message: string): string {
    return message.replaceAll(token, "[redacted]");
  }

  let shutdown: () => void = () => {};
  const stopped = new Promise<void>((resolve) => { shutdown = resolve; });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    await runner.start({ once: options.once });
    const output = options.json ? createScoutOutput("json", context.stdout) : context.output;
    output.writeValue({ hubUrl, spaceId, hostLabel, socketPath, once: options.once, commands: [...runner.commandKinds] }, () => [
      `Session Hub runner listening on ${socketPath} for ${hubUrl} (space "${spaceId}", host "${hostLabel}").`,
      ...(runner.commandKinds.length === 0
        ? ["Read-only: it reports sessions. Turns, approvals and cancels sent from the Hub are refused."]
        : []),
    ].join("\n"));
    if (options.once) await runner.drainSpool({ waitForDelivery: true });
    else await stopped;
  } catch (error) {
    throw new ScoutCliError(redact(`Session Hub runner failed: ${error instanceof Error ? error.message : String(error)}`));
  } finally {
    try {
      await runner.stop();
    } finally {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
    }
  }
}

function runLeave(env: Record<string, string | undefined>): { value: Record<string, unknown>; text: string } {
  const configPath = resolveSessionHubConfigPath({ env });
  const removed = removeSessionHubConfig({ env });
  return {
    value: { removed, configPath },
    text: removed
      ? `Left Session Hub and removed ${configPath}.`
      : "This host is not currently enrolled in a Session Hub.",
  };
}

export function resolveHubHookScoutCommand(
  env: Record<string, string | undefined>,
  argv1: string | undefined = process.argv[1],
): string {
  const explicit = env.SCOUT_CLI_BIN?.trim();
  if (explicit && isAbsolute(explicit) && existsSync(explicit)) {
    return explicit;
  }
  if (argv1 && isAbsolute(argv1)) {
    const file = basename(argv1);
    const candidates: string[] = [];
    if (file === "scout.mjs") {
      candidates.push(resolve(dirname(argv1), "scout"));
    } else if (file === "main.mjs" && basename(dirname(argv1)) === "dist") {
      candidates.push(resolve(dirname(argv1), "..", "bin", "scout"));
    }
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return "scout";
}

function runHooksInstall(options: HubOptions, cwd: string, env: Record<string, string | undefined>): { value: Record<string, unknown>; text: string } {
  const projectDir = options.project ? resolve(cwd, options.project) : undefined;
  let result;
  try {
    result = installSessionHubHooks({
      harness: options.harness ?? "all",
      projectDir,
      homeDir: env.HOME?.trim() || undefined,
      scoutCommand: resolveHubHookScoutCommand(env),
      dryRun: options.dryRun,
    });
  } catch (error) {
    throw new ScoutCliError(error instanceof Error ? error.message : String(error));
  }

  const lines = [
    result.dryRun
      ? "Session Hub hook install preview (dry-run; nothing written):"
      : "Installed Session Hub ingest hooks:",
    ...result.results.map((entry) =>
      `  ${entry.harness}: ${entry.action} ${entry.path} (${entry.events.length} events -> ${entry.command})`,
    ),
  ];

  return {
    value: {
      dryRun: result.dryRun,
      results: result.results.map(({ preview: _preview, ...rest }) => rest),
    },
    text: lines.join("\n"),
  };
}

async function sessionHubStatusValue(env: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const config = loadSessionHubConfig({ env });
  const configPath = resolveSessionHubConfigPath({ env });
  const socketPath = resolveSessionHubSocketPath({ env });
  const spoolDir = resolveSessionHubSpoolDir({ env });
  const socketReady = await isLocalHubIngestSocketReady(socketPath);
  const credential = await resolveSessionHubCredential({ env });

  if (!config) {
    return {
      enrolled: false,
      enabled: false,
      configPath,
      credentialAvailable: Boolean(credential),
      credentialSource: credential?.source ?? null,
      socketPath,
      socketReady,
      spoolDir,
    };
  }

  return {
    enrolled: true,
    enabled: config.enabled,
    hubUrl: config.hubUrl,
    spaceId: config.spaceId,
    hostId: config.hostId,
    hostLabel: config.hostLabel,
    shadowRefs: config.shadowRefs,
    consentAcceptedAt: config.consentAcceptedAt,
    acceptedItems: config.acceptedItems,
    configPath,
    credentialAvailable: Boolean(credential),
    credentialSource: credential?.source ?? null,
    socketPath,
    socketReady,
    spoolDir,
  };
}

function sessionHubStatusLines(status: Record<string, unknown>): string[] {
  if (!status.enrolled) {
    return [
      "Session Hub: not enrolled. Run `scout hub join <url> --accept`.",
      `  Runner socket: ${status.socketReady ? "ready" : "not listening"} (${status.socketPath})`,
    ];
  }
  return [
    `Session Hub: ${status.enabled ? "enrolled" : "disabled"} -> ${status.hubUrl} (space "${status.spaceId}", host "${status.hostLabel}")`,
    `  Credential:    ${status.credentialAvailable ? `ready (${status.credentialSource})` : "missing"}`,
    `  Runner socket: ${status.socketReady ? "ready" : "not listening"} (${status.socketPath})`,
    `  Shadow refs:   ${status.shadowRefs ? "enabled" : "disabled"}`,
  ];
}

function runInit(options: HubOptions): { value: Record<string, unknown>; text: string } {
  if (!options.inbox) throw new ScoutCliError("scout hub init needs --inbox <url>");
  let inbox: string;
  try {
    inbox = normalizeInboxUrl(options.inbox);
  } catch (error) {
    throw new ScoutCliError(error instanceof Error ? error.message : String(error));
  }
  const previous = loadHubConfig();
  const generated = !options.readToken;
  const config: HubConfig = {
    v: 1,
    inbox,
    readToken: options.readToken ?? previous?.readToken ?? newHubToken("shr"),
    writeToken: options.writeToken ?? previous?.writeToken ?? newHubToken("shw"),
    createdAt: previous?.createdAt || new Date().toISOString(),
  };
  const identity = loadOrCreateHubIdentity();
  saveHubConfig(config);
  const publicKey = Buffer.from(identity.publicKey).toString("base64url");
  const lines = [
    `Scout Hub is set up. Config and key: ${resolveHubHome()} (only you can read them).`,
    `Inbox: ${inbox}`,
    `Runtime public key: ${publicKey}`,
  ];
  if (generated && !previous) {
    lines.push(
      "",
      "New tokens were made. Put them on the inbox (from integrations/hub-inbox):",
      `  printf %s '${config.readToken}' | bunx wrangler@4 secret put READ_TOKEN`,
      `  printf %s '${config.writeToken}' | bunx wrangler@4 secret put WRITE_TOKEN`,
    );
  }
  lines.push("", "Next: scout hub connect claude-code <repo>");
  return { value: { inbox, home: resolveHubHome(), publicKey, tokensGenerated: generated && !previous }, text: lines.join("\n") };
}

function runConnect(options: HubOptions, cwd: string): { value: Record<string, unknown>; text: string } {
  const config = requireConfig();
  const existing = loadHubIdentity();
  if (!existing) throw new ScoutCliError("This runtime has no Scout Hub key. Run `scout hub init --inbox <url>`.");
  // Upgrade existing v1 identity in place with ML-KEM-768 keys so newly connected repos use hybrid PQ sealing.
  const identity = existing.pqPublicKey ? existing : loadOrCreateHubIdentity();
  const repoRoot = resolve(cwd, options.path ?? ".");
  let result;
  try {
    result = connectClaudeCode({
      repoRoot,
      config,
      recipientPublicKey: identity.publicKey,
      recipientPqPublicKey: identity.pqPublicKey,
      label: options.label,
    });
  } catch (error) {
    throw new ScoutCliError(error instanceof Error ? error.message : String(error));
  }
  const host = new URL(config.inbox).host;
  const text = [
    result.changed.length ? `Connected ${result.repoRoot} as "${result.label}". Changed: ${result.changed.join(", ")}.` : `Already connected as "${result.label}"; nothing changed.`,
    `Reporter v${result.reporterVersion}, sha256 ${result.reporterSha256}`,
    "",
    "Next:",
    "  1. Review and commit .claude/scout/ and .claude/settings.json, then push.",
    "     hub.json holds a write-only token: it can add sealed chunks to your inbox and nothing else.",
    `  2. If the repo's cloud environment limits network access, allow ${host}.`,
    "  3. Start a cloud session on the repo. It shows up in Scout within about a minute of its first tool call.",
  ].join("\n");
  return { value: { ...result }, text };
}

async function runConnectManagedAgents(options: HubOptions): Promise<{ value: Record<string, unknown>; text: string }> {
  const envName = options.apiKeyEnv ?? "ANTHROPIC_API_KEY";
  const apiKey = process.env[envName]?.trim();
  if (!apiKey) throw new ScoutCliError(`Set ${envName} to an API key of the workspace whose sessions Scout should read.`);
  const previous = loadManagedAgentsConfig();
  const label = options.label ?? previous?.label ?? "anthropic";
  if (!isValidManagedAgentsLabel(label)) throw new ScoutCliError(`--label "${label}" must be letters, digits, dot, dash or underscore`);
  const lookbackDays = options.sinceDays ? Number.parseInt(options.sinceDays, 10) : previous?.lookbackDays ?? 7;
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 90) throw new ScoutCliError("--since-days must be a whole number from 1 to 90");
  const config = {
    v: 1 as const, label, apiKey, lookbackDays,
    ...(options.baseUrl ? { baseURL: options.baseUrl } : previous?.baseURL ? { baseURL: previous.baseURL } : {}),
    createdAt: previous?.createdAt || new Date().toISOString(),
  };
  // Pull once now: it proves the key can read sessions, and fills the mirror.
  // On failure the previous config, if any, is put back unchanged.
  const result = await connectManagedAgents(config);
  if (result.status === "failed") {
    throw new ScoutCliError(`Could not read Managed Agents sessions: ${result.error}. ${result.restoredPrevious
      ? `The new key was not saved; the previous key (label "${previous?.label ?? label}") is still in use.`
      : "Nothing was saved."}`);
  }
  const { summary } = result;
  const days = `${lookbackDays} day${lookbackDays === 1 ? "" : "s"}`;
  const text = [
    `Connected Claude Managed Agents as "${label}". The key is kept in ${resolveHubHome()} (only you can read it).`,
    result.status === "pulled"
      ? `Found ${summary.listed} session${summary.listed === 1 ? "" : "s"} from the last ${days}; mirrored ${summary.appended} event${summary.appended === 1 ? "" : "s"}.`
      : "The key can read sessions. Another pull was already running, so the first pull with this key happens on the next pass.",
    "The runtime keeps pulling every 15 seconds. Scout lists these sessions under their agent's name.",
    `Sessions created more than ${days} ago stop syncing; widen the window with --since-days (at most 90).`,
  ].join("\n");
  return { value: { label, lookbackDays, status: result.status, ...summary }, text };
}

async function runConnectCodexCloud(options: HubOptions): Promise<{ value: Record<string, unknown>; text: string }> {
  const label = options.label?.trim() || "openai";
  if (!isValidCodexCloudLabel(label)) {
    throw new ScoutCliError(`Invalid label "${label}" — use letters, numbers, dots, hyphens, or underscores.`);
  }
  const auth = await checkCodexCloudAuth();
  if (!auth.loggedIn) {
    throw new ScoutCliError(auth.error || "Codex CLI is not logged in. Run `codex login` first.");
  }
  const defaultEnvId = options.envId?.trim() || null;
  saveCodexCloudConfig({
    v: 1,
    label,
    defaultEnvId,
    createdAt: new Date().toISOString(),
  });
  const pull = await new CodexCloudPuller().pullOnce();
  if (pull.error) {
    throw new ScoutCliError(`Connected Codex Cloud, but the initial task pull failed: ${pull.error}`);
  }
  const text = [
    `Connected Codex Cloud as "${label}" (${auth.authSummary ?? "ChatGPT login"}).`,
    defaultEnvId ? `Default environment: ${defaultEnvId}.` : "No default --env set yet; pass --env <ENV_ID> when launching or re-run with --env.",
    `Found ${pull.listed} cloud task${pull.listed === 1 ? "" : "s"}; mirrored ${pull.appended} event${pull.appended === 1 ? "" : "s"}.`,
    "The runtime keeps pulling every 15 seconds via `codex cloud list --json`.",
  ].join("\n");
  return { value: { label, defaultEnvId, authSummary: auth.authSummary, ...pull }, text };
}

type MirrorSession = { label: string; sessionId: string; bytes: number; updatedAt: string };

function mirroredSessions(): MirrorSession[] {
  const root = resolveHubClaudeMirrorRoot();
  const out: MirrorSession[] = [];
  let labels: string[] = [];
  try { labels = readdirSync(root); } catch { return out; }
  for (const label of labels) {
    let names: string[] = [];
    try { names = readdirSync(join(root, label)); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const stats = statSync(join(root, label, name));
      out.push({ label, sessionId: name.slice(0, -".jsonl".length), bytes: stats.size, updatedAt: stats.mtime.toISOString() });
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

async function runStatus(env: Record<string, string | undefined>): Promise<{ value: Record<string, unknown>; text: string }> {
  const sessionHub = await sessionHubStatusValue(env);
  const sessionHubLines = sessionHubStatusLines(sessionHub);
  const config = loadHubConfig();
  if (!config) {
    const managed = managedAgentsStatusLines();
    const codexCloud = codexCloudStatusLines();
    return {
      value: { configured: false, sessionHub, managedAgents: managedAgentsStatusValue(), codexCloud: codexCloudStatusValue() },
      text: [...sessionHubLines, "Claude Code cloud: not set up. Run `scout hub init --inbox <url>`.", ...managed, ...codexCloud].join("\n"),
    };
  }
  let inbox: Record<string, unknown>;
  try {
    inbox = { reachable: true, ...(await new HubInboxClient(config.inbox, config.readToken).health()) };
  } catch (error) {
    inbox = { reachable: false, error: error instanceof Error ? error.message : String(error) };
  }
  const statusPath = join(resolveHubHome(), "status.json");
  const lastCollect = existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, "utf8")) as Partial<HubCollectSummary> : null;
  const waiting = lastCollect?.waitingFiles ?? [];
  const now = Date.now();
  const sessions = mirroredSessions();
  const lines = [
    ...sessionHubLines,
    `Inbox: ${config.inbox} ${inbox.reachable ? `(reachable, ${inbox.pending ?? "?"} waiting)` : `(not reachable: ${inbox.error})`}`,
    lastCollect
      ? `Last collect: ${lastCollect.at}, ${lastCollect.appended} appended, ${lastCollect.waiting} waiting${lastCollect.error ? `, error: ${lastCollect.error}` : ""}`
      : "Last collect: never",
    ...(waiting.length ? [
      "Waiting for earlier bytes:",
      ...waiting.map((file) => {
        const seconds = Math.max(0, Math.floor((now - Date.parse(file.waitingSince)) / 1_000));
        return `  ${file.label}/${file.file} (session ${file.sessionId}): ${file.mirroredBytes} bytes mirrored, waiting offset ${file.waitingOffset}, waiting ${seconds}s`;
      }),
    ] : []),
    `Mirror: ${resolveHubClaudeMirrorRoot()}`,
    ...(sessions.length
      ? sessions.slice(0, 20).map((s) => `  ${s.label}/${s.sessionId}  ${s.bytes} bytes  ${s.updatedAt}`)
      : ["  no cloud sessions yet"]),
  ];
  lines.push(...managedAgentsStatusLines(), ...codexCloudStatusLines());
  return { value: { configured: true, sessionHub, inbox: { url: config.inbox, ...inbox }, lastCollect, sessions, managedAgents: managedAgentsStatusValue(), codexCloud: codexCloudStatusValue() }, text: lines.join("\n") };
}

function managedAgentsStatusValue(): Record<string, unknown> {
  let config;
  try { config = loadManagedAgentsConfig(); } catch (error) { return { configured: false, error: error instanceof Error ? error.message : String(error) }; }
  if (!config) return { configured: false };
  return { configured: true, label: config.label, lookbackDays: config.lookbackDays, mirror: resolveManagedAgentsMirrorRoot(), lastPull: readManagedAgentsStatus() };
}

function managedAgentsStatusLines(): string[] {
  const value = managedAgentsStatusValue();
  if (!value.configured) return [value.error ? `Managed Agents: ${value.error}` : "Managed Agents: not connected. Run `scout hub connect managed-agents`."];
  const last = value.lastPull as ReturnType<typeof readManagedAgentsStatus>;
  return [
    `Managed Agents: "${value.label}", sessions from the last ${value.lookbackDays} days`,
    last
      ? `  Last pull: ${last.at}, ${last.listed} listed, ${last.changed} changed, ${last.appended} events mirrored${last.error ? `, error: ${last.error}` : ""}`
      : "  Last pull: never",
    `  Mirror: ${value.mirror}`,
  ];
}

function codexCloudStatusValue(): Record<string, unknown> {
  let config;
  try { config = loadCodexCloudConfig(); } catch (error) { return { configured: false, error: error instanceof Error ? error.message : String(error) }; }
  if (!config) return { configured: false };
  return { configured: true, label: config.label, defaultEnvId: config.defaultEnvId, mirror: resolveCodexCloudMirrorRoot(), lastPull: readCodexCloudStatus() };
}

function codexCloudStatusLines(): string[] {
  const value = codexCloudStatusValue();
  if (!value.configured) return [value.error ? `Codex Cloud: ${value.error}` : "Codex Cloud: not connected. Run `scout hub connect codex-cloud`."];
  const last = value.lastPull as ReturnType<typeof readCodexCloudStatus>;
  return [
    `Codex Cloud: "${value.label}"${value.defaultEnvId ? ` (env ${value.defaultEnvId})` : ""}`,
    last
      ? `  Last pull: ${last.at}, ${last.listed} listed, ${last.changed} changed, ${last.appended} events mirrored${last.error ? `, error: ${last.error}` : ""}`
      : "  Last pull: never",
    `  Mirror: ${value.mirror}`,
  ];
}

async function runCollect(): Promise<{ value: Record<string, unknown>; text: string }> {
  const managed = loadManagedAgentsConfig();
  const codexCloud = loadCodexCloudConfig();
  if (!loadHubConfig()) {
    if (!managed && !codexCloud) requireConfig();
    const parts: string[] = [];
    const value: Record<string, unknown> = {};
    if (managed) {
      const pulled = await new ManagedAgentsPuller().pullOnce();
      if (pulled.error) throw new ScoutCliError(`Managed Agents pull failed: ${pulled.error}`);
      value.managedAgents = pulled;
      parts.push(managedAgentsPullText(pulled));
    }
    if (codexCloud) {
      const pulled = await new CodexCloudPuller().pullOnce();
      if (pulled.error) throw new ScoutCliError(`Codex Cloud pull failed: ${pulled.error}`);
      value.codexCloud = pulled;
      parts.push(`Codex Cloud: ${pulled.listed} listed, ${pulled.changed} changed, ${pulled.appended} events mirrored.`);
    }
    return { value, text: parts.join("\n") };
  }
  const pulled = managed ? await new ManagedAgentsPuller().pullOnce() : null;
  const pulledCodex = codexCloud ? await new CodexCloudPuller().pullOnce() : null;
  const summary = await new HubCollectorService().collectOnce();
  if (summary.error) throw new ScoutCliError(`Collect failed: ${summary.error}`);
  const text = summary.notes.includes("another collector is running")
    ? "The runtime is collecting right now; try again in a moment."
    : `Fetched ${summary.fetched}: ${summary.appended} appended, ${summary.duplicate} already had, ${summary.waiting} waiting for earlier bytes, ${summary.rejected} rejected.`
      + (summary.sessions.length ? `\nUpdated: ${summary.sessions.join(", ")}` : "");
  const extra = [
    ...(pulled ? [managedAgentsPullText(pulled)] : []),
    ...(pulledCodex ? [`Codex Cloud: ${pulledCodex.listed} listed, ${pulledCodex.changed} changed, ${pulledCodex.appended} events mirrored.`] : []),
  ];
  return {
    value: { ...summary, ...(pulled ? { managedAgents: pulled } : {}), ...(pulledCodex ? { codexCloud: pulledCodex } : {}) },
    text: extra.length ? `${text}\n${extra.join("\n")}` : text,
  };
}

function managedAgentsPullText(summary: Awaited<ReturnType<ManagedAgentsPuller["pullOnce"]>>): string {
  if (summary.error) return `Managed Agents: pull failed: ${summary.error}`;
  if (summary.notes.includes("another pull is running")) return "Managed Agents: the runtime is pulling right now.";
  return `Managed Agents: ${summary.listed} listed, ${summary.changed} changed, ${summary.appended} events mirrored.`
    + (summary.sessions.length ? `\nUpdated: ${summary.sessions.join(", ")}` : "");
}

export async function runHubCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args[0] === "mailbox" && !args.includes("--help")) {
    const [, action, id] = args;
    if (!(action === "pending" && args.length === 2 || action === "ack" && args.length === 3 && id?.trim())) {
      throw new ScoutCliError("Use scout hub mailbox pending or scout hub mailbox ack <event-id>.");
    }
    const secret = context.env.OPENSCOUT_HUB_SUBSCRIPTION;
    if (!secret) throw new ScoutCliError("Set OPENSCOUT_HUB_SUBSCRIPTION to your Hub subscription credential.");
    const inbox = new HubRecipient(secret);
    const value = action === "pending" ? await inbox.pending() : await inbox.acknowledge(id!);
    context.output.writeValue(value, () => JSON.stringify(value));
    return;
  }
  const options = parseHubCommandOptions(args[0] === "mailbox" ? ["--help"] : args);
  if (options.help) { context.output.writeText(renderHubCommandHelp()); return; }
  let result: { value: Record<string, unknown>; text: string };
  switch (options.command) {
    case "runner": return runRunner(context, options);
    case "join": result = await runJoin(options, context.env); break;
    case "leave": result = runLeave(context.env); break;
    case "hooks": result = runHooksInstall(options, context.cwd, context.env); break;
    case "init": result = runInit(options); break;
    case "connect":
      result = options.target === "managed-agents"
        ? await runConnectManagedAgents(options)
        : options.target === "codex-cloud"
          ? await runConnectCodexCloud(options)
          : runConnect(options, context.cwd);
      break;
    case "disconnect": {
      if (options.target === "managed-agents") {
        const removed = removeManagedAgentsConfig();
        result = {
          value: { removed },
          text: removed ? "Forgot the Managed Agents API key. Sessions already mirrored stay; delete the mirror folder to drop them." : "Managed Agents was not connected.",
        };
        break;
      }
      if (options.target === "codex-cloud") {
        const removed = removeCodexCloudConfig();
        result = {
          value: { removed },
          text: removed ? "Disconnected Codex Cloud. Mirrored tasks remain on disk until deleted." : "Codex Cloud was not connected.",
        };
        break;
      }
      const repoRoot = resolve(context.cwd, options.path ?? ".");
      const { changed } = disconnectClaudeCode(repoRoot);
      result = { value: { repoRoot, changed }, text: changed.length ? `Removed from ${repoRoot}: ${changed.join(", ")}. Commit the change.` : "Nothing to remove." };
      break;
    }
    case "collect": result = await runCollect(); break;
    default: result = await runStatus(context.env);
  }
  context.output.writeValue(result.value, () => result.text);
}
