import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  OPENSCOUT_PORTS,
  resolveConfiguredScoutWebHostname,
  resolveScoutWebNamedHostname,
  resolveWebPort,
  resolveOpenScoutLocalEdgeDirectory,
} from "@openscout/runtime/config";
import {
  buildOpenScoutLocalEdgeMdnsCommands,
  renderOpenScoutCaddyfile,
  resolveOpenScoutLocalEdgeConfig,
  type OpenScoutLocalEdgeConfig,
  type OpenScoutLocalEdgeScheme,
  ensureScoutLocalEdgeTrust,
  type ScoutLocalEdgeTrustReport,
} from "@openscout/runtime/daemon";
import { readTailscaleSelfWebHostsSync } from "@openscout/runtime/mesh";
import { resolveLegacyWebEntry } from "@openscout/runtime/client";
import {
  resolveBunExecutable as resolveResolvedBunExecutable,
} from "@openscout/runtime/harnesses";

import { readScoutBrokerNode } from "../../lib/core/broker/transport.ts";
import { resolveScoutBrokerUrl } from "../../lib/core/broker/url.ts";
import {
  createWebProvenanceDeps,
  readWebServerStatus,
  useWebServer,
  type WebProvenanceDeps,
  type WebServerChoice,
  type WebServerNextStep,
  type WebServerStatus,
  type WebServerUse,
} from "../../lib/host/web-provenance.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";
type ScoutServerAction = "start" | "restart" | "open" | "caddyfile" | "edge" | "trust";

export type ScoutWebControlStatus = {
  ok: boolean;
  running: boolean;
  starting: boolean;
  managed: boolean;
  webUrl: string;
  port: number;
  pid: number | null;
  error: string | null;
};

// Allow the owned child to drain (10s), force-exit (2s), and become ready (15s).
const SERVER_CONTROL_TIMEOUT_MS = 45_000;

type ScoutFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export function renderServerCommandHelp(): string {
  return [
    "scout server — Scout web UI (Bun runtime)",
    "",
    "Usage:",
    "  scout server status [--json]",
    "  scout server use <bundled|checkout> [--path <path>] [--cwd <dir>] [--dry-run] [--json]",
    "  scout server start [options]",
    "  scout server restart [options]",
    "  scout server open [options]",
    "  scout server caddyfile [options]",
    "  scout server edge [options]",
    "  scout server trust [options]",
    "  scout server control-plane open [options]  # deprecated alias for `scout server open`",
    "",
    "Subcommands:",
    "  status             Show the running web server and where its entry comes from. Reads only.",
    "  use bundled        Serve the web app inside Scout Desktop, or inside --path <Scout.app>.",
    "  use checkout       Serve the web app of the checkout at --path, or at or above --cwd.",
    "                     `use` sets the entry in legacy-app-services.json and removes an",
    "                     OPENSCOUT_WEB_SERVER_ENTRY override from the launch agent. It",
    "                     restarts nothing: it prints the command that applies the change.",
    "                     --dry-run prints the change and writes nothing.",
    "  start              Start the Scout web UI server.",
    "  restart            Restart the Scout web UI server via the broker service.",
    "  open               Open the Scout web UI (starts server on demand if needed).",
    "  caddyfile          Print the local edge Caddyfile for scout.local.",
    "  edge               Publish local names and run the Caddy edge.",
    "  trust              Trust Caddy's local CA root for Scout HTTPS.",
    "",
    "Options:",
    "  --host <h>        Bind host (default 127.0.0.1; explicit non-loopback opts into LAN)",
    "  --local-name NAME Node hostname or short alias to advertise (default <machine>.scout.local)",
    `  --port <n>        Listen port (default ${OPENSCOUT_PORTS.web}; optional override OPENSCOUT_WEB_PORT)`,
    "  --static          Serve built UI from disk",
    "  --static-root DIR Static client root (optional override OPENSCOUT_WEB_STATIC_ROOT)",
    "  --vite-url URL    Dev proxy target for non-API routes (optional override OPENSCOUT_WEB_VITE_URL)",
    "  --public-origin URL",
    "                    Public origin behind Caddy, e.g. https://scout.local",
    "  --http            Run/print only the plain HTTP edge on port 80 (default)",
    "  --https           Run/print only the HTTPS edge with Caddy local TLS",
    "  --both            Run/print HTTP and HTTPS edges",
    "  --advertised-host HOST",
    "                    Explicit node host to advertise/trust (default <machine>.scout.local)",
    "  --trusted-host HOST",
    "                    Additional trusted API host; may be repeated",
    "  --trusted-origin URL",
    "                    Additional trusted browser origin; may be repeated",
    "  --cwd DIR         Workspace / setup root (optional override OPENSCOUT_SETUP_CWD);",
    "                    for `use checkout`, where to look for the checkout",
    "  --path PATH       Browser path for `open` (default /); app, directory or server file for `use`",
    "",
    "Requires `bun` on PATH.",
  ].join("\n");
}

/** The apps supply the web server; the broker remains its only process owner. */
export function resolveScoutWebServerEntry(): string {
  return resolveScoutControlPlaneWebServerEntry();
}
export function resolveScoutControlPlaneWebServerEntry(): string {
  const selected = resolveLegacyWebEntry(process.env, dirname(fileURLToPath(import.meta.url)));
  if (selected) return selected;
  throw new ScoutCliError(
    "The web app is supplied by the Scout apps, not the Scout core. Install the apps and configure OPENSCOUT_WEB_SERVER_ENTRY.",
  );
}

const serverEnvFlags = new Map([
  ["--port", "OPENSCOUT_WEB_PORT"],
  ["--host", "OPENSCOUT_WEB_HOST"],
  ["--local-name", "OPENSCOUT_WEB_LOCAL_NAME"],
  ["--static-root", "OPENSCOUT_WEB_STATIC_ROOT"],
  ["--vite-url", "OPENSCOUT_WEB_VITE_URL"],
  ["--public-origin", "OPENSCOUT_WEB_PUBLIC_ORIGIN"],
  ["--advertised-host", "OPENSCOUT_WEB_ADVERTISED_HOST"],
  ["--trusted-host", "OPENSCOUT_WEB_TRUSTED_HOSTS"],
  ["--trusted-origin", "OPENSCOUT_WEB_TRUSTED_ORIGINS"],
  ["--cwd", "OPENSCOUT_SETUP_CWD"],
]);

function parseServerFlags(args: string[]) {
  const env: Record<string, string> = {};
  let openPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--static") {
      env.NODE_ENV = "production";
      continue;
    }
    if (arg === "--http" || arg === "--https" || arg === "--both") {
      env.OPENSCOUT_WEB_EDGE_SCHEME = arg.slice(2);
      continue;
    }
    const [flag, inline] = splitFlag(arg);
    if (flag === "--edge-scheme" && inline !== undefined) {
      if (inline !== "http" && inline !== "https" && inline !== "both") {
        throw new ScoutCliError("--edge-scheme must be http, https, or both");
      }
      env.OPENSCOUT_WEB_EDGE_SCHEME = inline;
      continue;
    }
    const key = serverEnvFlags.get(flag);
    if (!key && flag !== "--path") throw new ScoutCliError(`unknown option: ${arg}`);
    const value = inline ?? args[++i];
    if (inline === undefined && !value) throw new ScoutCliError(`${flag} requires a value`);
    if (!key) openPath = value;
    else if ((flag === "--trusted-host" || flag === "--trusted-origin") && env[key]) env[key] += `,${value}`;
    else env[key] = value;
  }
  return { env, openPath };
}

function splitEnvList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function appendEnvListValues(input: string | undefined, values: string[]): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of [...splitEnvList(input), ...values]) {
    const normalized = value.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out.length > 0 ? out.join(",") : undefined;
}

function buildServerCommandEnv(flagEnv: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env, ...flagEnv } as NodeJS.ProcessEnv;
  const trustedHosts = appendEnvListValues(
    env.OPENSCOUT_WEB_TRUSTED_HOSTS,
    readTailscaleSelfWebHostsSync(),
  );
  if (trustedHosts) {
    env.OPENSCOUT_WEB_TRUSTED_HOSTS = trustedHosts;
  }
  return env;
}

function assertBrokerManagedLifecycleFlags(
  action: ScoutServerAction,
  flagEnv: Record<string, string>,
  openPathSpecified: boolean,
): void {
  if (action !== "start" && action !== "restart" && action !== "open") {
    return;
  }
  const unsupported = Object.keys(flagEnv);
  if (unsupported.length > 0 || (action !== "open" && openPathSpecified)) {
    throw new ScoutCliError(
      `${action} is broker-managed and does not accept per-command web configuration. Configure the broker service instead.`,
    );
  }
}

export function resolveBunExecutable(env: NodeJS.ProcessEnv): string {
  const bun = resolveResolvedBunExecutable(env);
  if (bun) {
    return bun.path;
  }

  throw new ScoutCliError("Unable to locate Bun. Install Bun (https://bun.sh) or set OPENSCOUT_BUN_BIN.");
}

export async function withLiveBrokerInternalUrl(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (env.OPENSCOUT_BROKER_INTERNAL_URL?.trim() || env.OPENSCOUT_BROKER_URL?.trim()) {
    return env;
  }

  const node = await readScoutBrokerNode().catch(() => null);
  const brokerUrl = typeof node?.brokerUrl === "string" ? node.brokerUrl.trim() : "";
  if (!brokerUrl) {
    return env;
  }

  return {
    ...env,
    OPENSCOUT_BROKER_INTERNAL_URL: brokerUrl,
  };
}

function parseServerSelection(args: string[]): {
  action: ScoutServerAction;
  flagArgs: string[];
} {
  const [action, ...flagArgs] = args;
  switch (action) {
    case "start":
    case "restart":
    case "open":
    case "caddyfile":
    case "edge":
    case "trust":
      return { action, flagArgs };
    case "control-plane":
      return { action: args[1] === "open" ? "open" : "start", flagArgs: args.slice(2) };
  }
  throw new ScoutCliError(`unknown subcommand: ${args[0]} (try: scout server open)`);
}

export function normalizeServerOpenPath(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return "/";
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    throw new ScoutCliError("--path must be a local path, not an absolute URL");
  }
  if (trimmed.startsWith("/")) {
    return trimmed;
  }
  return `/${trimmed}`;
}

function resolveServerPort(env: NodeJS.ProcessEnv): number {
  const envValue = (env.OPENSCOUT_WEB_PORT ?? env.SCOUT_WEB_PORT)?.trim();
  if (envValue) {
    const port = Number.parseInt(envValue, 10);
    if (!Number.isFinite(port) || port <= 0) {
      throw new ScoutCliError(`invalid port: ${envValue}`);
    }
    return port;
  }
  return resolveWebPort();
}

function resolveServerEdgeScheme(env: NodeJS.ProcessEnv): OpenScoutLocalEdgeScheme {
  const value = env.OPENSCOUT_WEB_EDGE_SCHEME?.trim().toLowerCase();
  if (!value) return "both";
  if (value === "http" || value === "https" || value === "both") return value;
  throw new ScoutCliError(`invalid edge scheme: ${value}`);
}

function resolveServerLocalEdgeConfig(env: NodeJS.ProcessEnv): OpenScoutLocalEdgeConfig {
  const port = resolveServerPort(env);
  const portalHost = env.OPENSCOUT_WEB_PORTAL_HOST?.trim() || "scout.local";
  const nodeHost = env.OPENSCOUT_WEB_ADVERTISED_HOST?.trim()
    || (env.OPENSCOUT_WEB_LOCAL_NAME?.trim()
      ? resolveScoutWebNamedHostname(env.OPENSCOUT_WEB_LOCAL_NAME)
      : resolveConfiguredScoutWebHostname());
  return resolveOpenScoutLocalEdgeConfig({
    portalHost,
    nodeHost,
    scheme: resolveServerEdgeScheme(env),
    webPort: port,
    viteDevUrl: env.OPENSCOUT_WEB_VITE_URL,
    viteHmrPath: env.OPENSCOUT_WEB_VITE_HMR_PATH,
    extraHosts: splitEnvList(env.OPENSCOUT_WEB_TRUSTED_HOSTS),
  });
}

function renderLocalEdgeTrustResult(result: ScoutLocalEdgeTrustReport): string {
  const lines = [
    "Scout local HTTPS trust",
    `Status: ${result.status}`,
    `Detail: ${result.detail}`,
    `Root CA: ${result.rootCertificatePath}`,
  ];
  if (result.trustCommand) {
    lines.push(`Trust: ${result.trustCommand}`);
  }
  return lines.join("\n");
}

export function resolveServerBrowserUrl(env: NodeJS.ProcessEnv, port: number, openPath: string): string {
  const publicOrigin = env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim();
  const portalHost = env.OPENSCOUT_WEB_PORTAL_HOST?.trim() || "scout.local";
  const base = publicOrigin
    ? publicOrigin.replace(/\/+$/, "")
    : `http://${resolveScoutWebNamedHostname(portalHost)}:${port}`;
  return new URL(normalizeServerOpenPath(openPath), base).toString();
}

async function openBrowser(url: string): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let command: string;
    let args: string[];

    if (process.platform === "darwin") {
      command = "open";
      args = [url];
    } else if (process.platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", url];
    } else {
      command = "xdg-open";
      args = [url];
    }

    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        rejectPromise(new ScoutCliError(`could not open a browser automatically; ${command} is not available`));
        return;
      }
      rejectPromise(error);
    });
    child.once("spawn", () => {
      child.unref();
      resolvePromise();
    });
  });
}

function resolveScoutLocalEdgeCaddyfilePath(): string {
  const dir = resolveOpenScoutLocalEdgeDirectory();
  mkdirSync(dir, { recursive: true });
  return join(dir, "Caddyfile");
}

function resolveCaddyExecutable(env: NodeJS.ProcessEnv): string {
  return env.OPENSCOUT_CADDY_BIN?.trim() || "caddy";
}

function spawnMdnsProxy(input: {
  name: string;
  host: string;
  port: number;
  scheme: "http" | "https";
}): ReturnType<typeof spawn>[] {
  return buildOpenScoutLocalEdgeMdnsCommands(input).map(({ command, args }) => {
    const child = spawn(command, args, { stdio: "ignore" });
    // Discovery is best effort: a missing publisher must not take the edge down.
    child.once("error", (error) => {
      console.warn(`[local-edge] mDNS advertisement for ${input.host} failed: ${error.message}`);
    });
    return child;
  });
}

async function runScoutLocalEdge(env: NodeJS.ProcessEnv): Promise<void> {
  const config = resolveServerLocalEdgeConfig(env);
  const schemes = config.scheme === "both" ? ["http", "https"] as const : [config.scheme] as const;
  const caddyfilePath = resolveScoutLocalEdgeCaddyfilePath();
  writeFileSync(caddyfilePath, renderOpenScoutCaddyfile(config), "utf8");

  const mdnsProcesses = schemes.flatMap((scheme) => {
    const edgePort = scheme === "https" ? 443 : 80;
    const suffix = scheme.toUpperCase();
    return [
      ...spawnMdnsProxy({
        name: `Scout Local ${suffix}`,
        host: config.portalHost,
        port: edgePort,
        scheme,
      }),
      ...spawnMdnsProxy({
        name: `Scout ${config.nodeHost} ${suffix}`,
        host: config.nodeHost,
        port: edgePort,
        scheme,
      }),
    ];
  });

  const cleanup = () => {
    for (const processRef of mdnsProcesses) {
      if (!processRef.killed) {
        processRef.kill("SIGTERM");
      }
    }
  };

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const caddy = spawn(resolveCaddyExecutable(env), [
      "run",
      "--config",
      caddyfilePath,
      "--adapter",
      "caddyfile",
    ], {
      stdio: "inherit",
      env,
    });
    caddy.once("error", (error: NodeJS.ErrnoException) => {
      cleanup();
      if (error.code === "ENOENT") {
        rejectPromise(new ScoutCliError("Caddy is not installed. Install Caddy or set OPENSCOUT_CADDY_BIN."));
        return;
      }
      rejectPromise(error);
    });

    caddy.once("exit", (code, signal) => {
      cleanup();
      if (signal === "SIGINT" || signal === "SIGTERM") {
        resolvePromise();
        return;
      }
      if (signal) {
        rejectPromise(new ScoutCliError(`local edge exited on signal ${signal}`));
        return;
      }
      if (code !== 0 && code !== null) {
        rejectPromise(new ScoutCliError(`local edge exited with code ${code}`));
        return;
      }
      resolvePromise();
    });
  });
}

export async function requestScoutWebControl(
  action: "start" | "restart",
  options: {
    brokerUrl?: string;
    fetchImpl?: ScoutFetch;
  } = {},
): Promise<ScoutWebControlStatus> {
  const brokerUrl = options.brokerUrl ?? resolveScoutBrokerUrl();
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(new URL(`/v1/web/${action}`, brokerUrl), {
      method: "POST",
      headers: { accept: "application/json", connection: "close" },
      signal: AbortSignal.timeout(SERVER_CONTROL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ScoutCliError(
      `Scout broker did not respond while trying to ${action} the web server: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const status = await response.json().catch(() => null) as ScoutWebControlStatus | null;
  if (!response.ok || !status?.ok) {
    throw new ScoutCliError(status?.error ?? `Scout broker could not ${action} the web server (HTTP ${response.status}).`);
  }
  return status;
}

function renderServerControlResult(action: "start" | "restart", status: ScoutWebControlStatus): string {
  const verb = action === "start" ? "Started" : "Restarted";
  const ownership = status.managed ? "broker-managed" : "already running outside broker management";
  return `${verb} Scout web at ${status.webUrl} (${ownership}).`;
}

export function parseServerUseArgs(args: string[], cwd: string): WebServerChoice {
  const usage = "Usage: scout server use <bundled|checkout> [--path <path>] [--cwd <dir>] [--dry-run] [--json]";
  const modes: string[] = [];
  let path: string | null = null;
  let from = cwd;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const [flag, inline] = arg.startsWith("--") ? splitFlag(arg) : [arg, undefined];
    if (flag === "--dry-run" && inline === undefined) {
      dryRun = true;
    } else if (flag === "--path" || flag === "--cwd") {
      const value = inline ?? args[++index];
      if (!value) throw new ScoutCliError(`${flag} requires a value`);
      if (flag === "--path") path = value;
      else from = resolve(cwd, value);
    } else if (flag.startsWith("-")) {
      throw new ScoutCliError(`unknown option: ${args[index]}. ${usage}`);
    } else {
      modes.push(flag);
    }
  }
  const [mode] = modes;
  if (modes.length !== 1 || (mode !== "bundled" && mode !== "checkout")) {
    throw new ScoutCliError(`${modes.length ? `cannot use ${modes.join(" ")}` : "missing which web server to use"}. ${usage}`);
  }
  return { mode, path, cwd: from, dryRun };
}

function splitFlag(argument: string): [string, string | undefined] {
  const at = argument.indexOf("=");
  return at < 0 ? [argument, undefined] : [argument.slice(0, at), argument.slice(at + 1)];
}

function renderNextStep(next: WebServerNextStep): string {
  return `next      ${next.command ? `${next.command}\n          ` : ""}${next.reason}`;
}

export function renderWebServerStatus(status: WebServerStatus): string {
  const facts = [
    status.pid === null ? null : `pid ${status.pid}`,
    status.managed === null ? "the runtime did not answer" : status.state !== "running" ? null
      : status.managed ? "broker-managed" : "outside broker management",
  ].filter(Boolean).join(", ");
  const { config, serviceDefinition: definition } = status;
  const lines = [
    `Scout web is ${status.state === "unknown" ? "in an unknown state" : status.state}${facts ? ` (${facts})` : ""}.`,
    `url       ${status.url}`,
    `source    ${status.provenance ?? "none"}${status.provenance === "override" && status.entryKind ? ` (${status.entryKind})` : ""}`,
    `entry     ${status.entry ?? (status.provenance === "override" ? "none; an empty OPENSCOUT_WEB_SERVER_ENTRY turns web off" : "none configured")}`,
    `config    ${config.path ?? "unknown"}: ${config.error ?? config.entry ?? "no web entry"}`,
  ];
  if (definition.entry !== null) lines.push(`override  ${definition.path ?? "the runtime's environment"}: OPENSCOUT_WEB_SERVER_ENTRY=${definition.entry}`);
  if (definition.state === "unknown") lines.push(`warning   ${definition.path ?? "The service definition"} could not be read, so it may override the entry.`);
  for (const finding of status.findings) {
    lines.push(`warning   ${finding.code === "web.provenance-conflict"
      ? "The override and the config name different servers, and the override wins. Keep one: `scout server use bundled` or `scout server use checkout --path <dir>`."
      : finding.message}`);
  }
  if (status.next) lines.push(renderNextStep(status.next));
  return lines.join("\n");
}

export function renderWebServerUse(result: WebServerUse): string {
  const { config, serviceDefinition: definition } = result;
  const described = (value: { provenance: string | null; entry: string | null }) =>
    value.entry ? `${value.provenance} ${value.entry}` : "none";
  const lines = [
    !result.changed ? `Scout web already uses the ${result.after.provenance} server. Nothing to change.`
      : result.dryRun ? `Dry run: Scout web would use the ${result.after.provenance} server. Nothing was written.`
      : `Scout web is set to the ${result.after.provenance} server.`,
    `before    ${described(result.before)}`,
    `after     ${described(result.after)}`,
    `config    ${config.path}: ${config.changed ? `web.entry ${config.before ?? "(unset)"} -> ${config.after}` : "unchanged"}`,
  ];
  if (definition) lines.push(`override  ${definition.path}: ${definition.variable}=${definition.before} -> removed`);
  if (result.next) lines.push(renderNextStep(result.next));
  return lines.join("\n");
}

export async function runServerCommand(
  context: ScoutCommandContext,
  args: string[],
  provenanceDeps: (env: NodeJS.ProcessEnv) => WebProvenanceDeps = createWebProvenanceDeps,
): Promise<void> {
  if (args.length === 0 || args[0] === "help" || args[0] === "--help" || args[0] === "-h"
    || ((args[0] === "status" || args[0] === "use") && hasHelpFlagBeforeSeparator(args))) {
    context.output.writeText(renderServerCommandHelp());
    return;
  }

  if (args[0] === "status") {
    if (args.length > 1) throw new ScoutCliError(`unexpected arguments for server status: ${args.slice(1).join(" ")}`);
    context.output.writeValue(await readWebServerStatus(provenanceDeps(context.env)), renderWebServerStatus);
    return;
  }
  if (args[0] === "use") {
    const choice = parseServerUseArgs(args.slice(1), context.cwd);
    context.output.writeValue(await useWebServer(provenanceDeps(context.env), choice), renderWebServerUse);
    return;
  }

  const selection = parseServerSelection(args);
  const { env: flagEnv, openPath } = parseServerFlags(selection.flagArgs);
  assertBrokerManagedLifecycleFlags(selection.action, flagEnv, openPath !== undefined);
  const mergedEnv = buildServerCommandEnv(flagEnv);

  const { action } = selection;
  switch (action) {
    case "open": {
      const status = await requestScoutWebControl("start");
      const browserUrl = resolveServerBrowserUrl(mergedEnv, status.port, openPath ?? "/");
      await openBrowser(browserUrl);
      context.output.writeText(`Opened Scout web at ${browserUrl} (${status.managed ? "broker-managed" : "already running outside broker management"}).`);
      return;
    }
    case "caddyfile":
      context.output.writeText(renderOpenScoutCaddyfile(resolveServerLocalEdgeConfig(mergedEnv)));
      return;
    case "edge":
      return runScoutLocalEdge(mergedEnv);
    case "trust":
      context.output.writeText(renderLocalEdgeTrustResult(ensureScoutLocalEdgeTrust({ env: mergedEnv })));
      return;
    case "restart":
    case "start":
      context.output.writeText(renderServerControlResult(action, await requestScoutWebControl(action)));
      return;
    default:
      return assertNever(action);
  }
}

function assertNever(action: never): never {
  throw new ScoutCliError(`unknown server action: ${action}`);
}
