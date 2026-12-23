import { parseLogin, runLogin, type RequestLogin } from "./providers-login.ts";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import { readWebAuthToken, resolveWebPort } from "@openscout/runtime/local-config";
import {
  buildOrchestrationProviderMap,
  isOrchestrationRoleId,
  ORCHESTRATION_ROLE_IDS,
  renderOrchestrationProviderMap,
} from "@openscout/protocol";
import type {
  OrchestrationRoleId,
  OrchestrationRoutingBias,
  ProviderExecutionIdentity,
  ProviderQuotaRead,
  ProviderQuotaReadWindow,
} from "@openscout/protocol";
import { listQuotaWatches } from "@openscout/runtime";
import {
  executeProvidersAction,
  resolveExecutionIdentity,
  renderProvidersActionText,
} from "../../lib/core/providers/providers-service.ts";
import {
  buildProviderUsageReport,
  PROVIDER_QUOTA_STALE_AFTER_MS,
  providerLabel,
  type ProviderQuotaPoolIdentity,
  type ProviderStatusLine,
  type ProviderUsageFormatOptions,
  type ProviderUsageFreshness,
  type ProviderUsageProvider,
  type ProviderUsageReport,
  type ProviderUsageWindow,
} from "../../lib/core/providers/usage-report.ts";
import {
  readProviderUsageAllHosts,
  readProviderUsageOnMachine,
  renderFleetProviderUsageText,
  type FleetProviderUsageReport,
  type MachineProviderUsageResult,
} from "../../lib/core/mesh/provider-quotas.ts";

export {
  buildProviderUsageReport,
  PROVIDER_QUOTA_STALE_AFTER_MS,
  type ProviderQuotaPoolIdentity,
  type ProviderStatusLine,
  type ProviderUsageFormatOptions,
  type ProviderUsageFreshness,
  type ProviderUsageProvider,
  type ProviderUsageReport,
  type ProviderUsageWindow,
};

const HELP_FLAGS = new Set(["--help", "-h", "help"]);

export type ProvidersCommandOptions =
  | ReturnType<typeof parseLogin>
  | { command: "help" }
  | { command: "usage"; forceRefresh: boolean; onHost?: string; allHosts?: boolean }
  | { command: "map"; forceRefresh: boolean; role: OrchestrationRoleId | null; onHost?: string }
  | { command: "advise"; forceRefresh: boolean; role: OrchestrationRoleId | null; bias: OrchestrationRoutingBias; onHost?: string }
  | {
    command: "watch";
    forceRefresh: boolean;
    mode: "register" | "list" | "cancel";
    remainingBelow?: number;
    remainingAtLeast?: number;
    note?: string;
    ttlMinutes?: number;
    cancelId?: string;
  };

export type ProvidersCommandDependencies = ProviderUsageFormatOptions & {
  /** Reads the Scout app's quota (`/api/service-budgets`). Null when the app is not answering. */
  loginRequest?: RequestLogin;
  readApp?: (context: ScoutCommandContext, refresh: boolean, signal?: AbortSignal) => Promise<unknown | null>;
  readJson?: typeof readProviderQuotaJson;
  readRemoteUsage?: (machine: string, context: ScoutCommandContext) => Promise<MachineProviderUsageResult>;
  readAllHostsUsage?: (context: ScoutCommandContext) => Promise<FleetProviderUsageReport>;
  watchStorePath?: string;
  executionIdentity?: ProviderExecutionIdentity;
  signal?: AbortSignal;
};

export function renderProvidersCommandHelp(): string {
  return [
    "Usage:",
    "  scout providers login <claude|codex> [--on <host>] [--console|--claudeai|--sso] [--email <email>] [--no-open] [--force] [--json]",
    "  scout providers usage [--on <machine> | --all-hosts] [--refresh | --cached] [--json]",
    "  scout providers map [--on <machine>] [--refresh | --cached] [--role <role>] [--json]",
    "  scout providers advise [--on <machine>] [--role <role>] [--bias <capability|balanced|quota>] [--refresh | --cached] [--json]",
    "  scout providers watch (--below <pct> | --recover-at <pct>) --note <text> [--ttl-minutes <n>] [--refresh | --cached] [--json]",
    "  scout providers watch --list [--json]",
    "  scout providers watch --cancel <id> [--json]",
    "",
    "Read passive runtime observations, get quota-aware advice, or manage quota guardrail watches.",
    "",
    "The usage view prints percent used, percent remaining, local reset time,",
    "source, and freshness for every provider quota window. The map combines",
    "those windows with a small role/model/provider policy; it recommends dispatches",
    "but does not create durable `scout role` assignments.",
    "",
    `Map/advise roles: ${ORCHESTRATION_ROLE_IDS.join(", ")}`,
    "",
    "Options:",
    "  --on <machine>      Read provider quotas from another mesh machine (aliases: --host, --machine).",
    "  --all-hosts         Read provider quotas in parallel across every visible mesh machine (usage only).",
    "  --refresh           Request refresh (default for usage/map); runtime reports unsupported.",
    "                      Reads remain passive; no polling, app or dashboard refresh.",
    "  --cached            Read passive observations without requesting refresh.",
    "  --role <role>       Limit map to one role, or request stay/delegate advice for a role.",
    "  --bias <mode>       Routing bias for advise: capability, balanced (default), or quota.",
    "  --recover-at <pct>  Signal once all windows have this much free quota on a provider advice read.",
    "                      A reminder only. No automatic retry or model switch.",
    "  --below <pct>       Threshold remaining percentage (1-100) for watch registration.",
    "  --note <text>       Agent-authored strategy reminder for watch callback.",
    "  --ttl-minutes <n>   Watch lifetime in minutes (default 360).",
    "  --list              List stored quota watches.",
    "  --cancel <id>       Cancel an active quota watch by id.",
    "  --json              Emit structured JSON (global Scout flag).",
    "",
    "Usage keeps account/endpoint/session pools separate, with capture provenance.",
    "Unknown is not zero. Facts older than 1h or past reset are labeled stale.",
    "Map refuses unknown, stale, incomplete or ambiguous observed quota pools;",
    "there is no per-pool selector in this increment. Inspect usage instead.",
    "Map quota pools are observation provenance, not a dispatch account binding.",
    "",
    "Examples:",
    "  scout providers usage",
    "  scout providers usage --on mini",
    "  scout providers usage --all-hosts",
    "  scout providers map",
    "  scout providers map --role implementation --cached",
    "  scout providers advise --role code_review",
    "  scout providers watch --below 20 --note \"Switch to concise wrap-up\"",
  ].join("\n");
}

const ROUTING_BIASES = new Set<OrchestrationRoutingBias>(["capability", "balanced", "quota"]);

export function parseProvidersCommandOptions(args: string[]): ProvidersCommandOptions {
  const action = args[0];
  if (!action || HELP_FLAGS.has(action)) return { command: "help" };
  if (action === "login") return args.some(arg => HELP_FLAGS.has(arg)) ? { command: "help" } : parseLogin(args.slice(1));
  if (action !== "usage" && action !== "map" && action !== "advise" && action !== "watch") {
    throw new ScoutCliError(`unknown providers action: ${action} (try: scout providers login, usage, map, advise, or watch)`);
  }
  if (args.slice(1).some((arg) => HELP_FLAGS.has(arg))) return { command: "help" };

  let forceRefresh = action === "usage" || action === "map";
  let refreshMode: "refresh" | "cached" | null = null;
  let role: OrchestrationRoleId | null = null;
  let bias: OrchestrationRoutingBias = "balanced";
  let remainingBelow: number | undefined;
  let remainingAtLeast: number | undefined;
  let note: string | undefined;
  let ttlMinutes: number | undefined;
  let listWatches = false;
  let cancelId: string | undefined;
  let onHost: string | undefined;
  let allHosts = false;

  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--on" || arg === "--host" || arg === "--machine") {
      if (action === "watch") {
        throw new ScoutCliError("providers watch is local-only and does not accept --on");
      }
      const nextHost = args[index + 1]?.trim();
      if (!nextHost || nextHost.startsWith("-")) {
        throw new ScoutCliError(`providers ${action} ${arg} requires a machine name or node id`);
      }
      onHost = nextHost;
      index += 1;
      continue;
    }
    if (arg === "--all-hosts") {
      if (action !== "usage") {
        throw new ScoutCliError(`providers ${action} does not accept --all-hosts (use: scout providers usage --all-hosts)`);
      }
      allHosts = true;
      continue;
    }
    if (arg === "--refresh" || arg === "--cached") {
      const nextMode = arg === "--refresh" ? "refresh" : "cached";
      if (refreshMode && refreshMode !== nextMode) {
        throw new ScoutCliError(`providers ${action} accepts only one of --refresh or --cached`);
      }
      refreshMode = nextMode;
      forceRefresh = nextMode === "refresh";
      continue;
    }
    if (arg === "--role") {
      if (action !== "map" && action !== "advise") {
        throw new ScoutCliError(`providers ${action} does not accept --role`);
      }
      const nextRole = args[index + 1];
      if (!nextRole || !isOrchestrationRoleId(nextRole)) {
        throw new ScoutCliError(`providers ${action} --role must be one of: ${ORCHESTRATION_ROLE_IDS.join(", ")}`);
      }
      role = nextRole;
      index += 1;
      continue;
    }
    if (arg === "--bias") {
      if (action !== "advise") {
        throw new ScoutCliError(`providers ${action} does not accept --bias`);
      }
      const nextBias = args[index + 1] as OrchestrationRoutingBias | undefined;
      if (!nextBias || !ROUTING_BIASES.has(nextBias)) {
        throw new ScoutCliError("providers advise --bias must be one of: capability, balanced, quota");
      }
      bias = nextBias;
      index += 1;
      continue;
    }
    if (arg === "--below" || arg === "--recover-at") {
      if (action !== "watch") {
        throw new ScoutCliError(`providers ${action} does not accept ${arg}`);
      }
      const raw = Number(args[index + 1]);
      if (!Number.isFinite(raw) || raw < 1 || raw > 100) {
        throw new ScoutCliError(`providers watch ${arg} must be a percentage between 1 and 100`);
      }
      if (remainingBelow !== undefined || remainingAtLeast !== undefined) throw new ScoutCliError("Choose one quota threshold.");
      if (arg === "--recover-at") remainingAtLeast = raw;
      else remainingBelow = raw;
      index += 1;
      continue;
    }
    if (arg === "--note") {
      if (action !== "watch") {
        throw new ScoutCliError(`providers ${action} does not accept --note`);
      }
      const nextNote = args[index + 1]?.trim();
      if (!nextNote) {
        throw new ScoutCliError("providers watch --note requires a non-empty reminder string");
      }
      note = nextNote;
      index += 1;
      continue;
    }
    if (arg === "--ttl-minutes") {
      if (action !== "watch") {
        throw new ScoutCliError(`providers ${action} does not accept --ttl-minutes`);
      }
      const raw = Number(args[index + 1]);
      if (!Number.isFinite(raw) || raw < 5 || raw > 10_080) {
        throw new ScoutCliError("providers watch --ttl-minutes must be between 5 and 10080");
      }
      ttlMinutes = Math.round(raw);
      index += 1;
      continue;
    }
    if (arg === "--list") {
      if (action !== "watch") {
        throw new ScoutCliError(`providers ${action} does not accept --list`);
      }
      listWatches = true;
      continue;
    }
    if (arg === "--cancel") {
      if (action !== "watch") {
        throw new ScoutCliError(`providers ${action} does not accept --cancel`);
      }
      const nextId = args[index + 1]?.trim();
      if (!nextId) {
        throw new ScoutCliError("providers watch --cancel requires a watch id");
      }
      cancelId = nextId;
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new ScoutCliError(`unknown providers ${action} option: ${arg}`);
    }
    throw new ScoutCliError(`unexpected providers ${action} argument: ${arg}`);
  }
  if (onHost && allHosts) {
    throw new ScoutCliError("providers usage accepts either --on <machine> or --all-hosts, not both");
  }
  if (action === "usage") {
    return {
      command: "usage",
      forceRefresh,
      ...(onHost ? { onHost } : {}),
      ...(allHosts ? { allHosts } : {}),
    };
  }
  if (action === "map") return { command: "map", forceRefresh, role, ...(onHost ? { onHost } : {}) };
  if (action === "advise") return { command: "advise", forceRefresh, role, bias, ...(onHost ? { onHost } : {}) };
  if (listWatches && (cancelId || remainingBelow !== undefined || remainingAtLeast !== undefined || note !== undefined)) {
    throw new ScoutCliError("providers watch --list cannot be combined with --cancel, --below, --recover-at, or --note");
  }
  if (cancelId && (remainingBelow !== undefined || remainingAtLeast !== undefined || note !== undefined)) {
    throw new ScoutCliError("providers watch --cancel cannot be combined with --below, --recover-at or --note");
  }
  if (listWatches) return { command: "watch", forceRefresh, mode: "list" };
  if (cancelId) return { command: "watch", forceRefresh, mode: "cancel", cancelId };
  if ((remainingBelow === undefined && remainingAtLeast === undefined) || !note) {
    throw new ScoutCliError("providers watch requires --below <pct> or --recover-at <pct> and --note <text> (or use --list / --cancel <id>)");
  }
  return { command: "watch", forceRefresh, mode: "register", ...(remainingAtLeast !== undefined ? { remainingAtLeast } : { remainingBelow }), note, ttlMinutes };
}

export async function runProvidersCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: ProvidersCommandDependencies = {},
): Promise<void> {
  const options = parseProvidersCommandOptions(args);
  if (options.command === "help") {
    context.output.writeText(renderProvidersCommandHelp());
    return;
  }

  if (options.command === "login") return runLogin(context, options, dependencies.loginRequest, dependencies.signal);

  const readScopedUsage = async (refresh: boolean, targetHost?: string): Promise<ProviderUsageReport> => {
    if (!targetHost) {
      return readProviderUsage(context, { refresh, ...dependencies });
    }
    const remote = dependencies.readRemoteUsage
      ? await dependencies.readRemoteUsage(targetHost, context)
      : await readProviderUsageOnMachine(targetHost, {
          brokerUrl: context.env.OPENSCOUT_BROKER_URL?.trim() || undefined,
          now: dependencies.now,
          locale: dependencies.locale,
          timeZone: dependencies.timeZone,
          readLocalUsage: () => readProviderUsage(context, { refresh, ...dependencies }),
        });
    return remote.usage;
  };

  if (options.command === "advise") {
    const result = await executeProvidersAction(
      {
        ...(options.role ? { role: options.role } : {}),
        bias: options.bias,
        refresh: options.forceRefresh,
      },
      {
        env: context.env,
        remoteObservation: Boolean(options.onHost),
        readUsage: (readOpts) => readScopedUsage(Boolean(readOpts.refresh), options.onHost),
        now: dependencies.now,
        watchStorePath: dependencies.watchStorePath,
        identity: dependencies.executionIdentity,
      },
    );
    context.output.writeValue(result, renderProvidersActionText);
    return;
  }

  if (options.command === "watch") {
    if (options.mode === "list") {
      const identity = dependencies.executionIdentity ?? await resolveExecutionIdentity(context.env);
      const watches = listQuotaWatches({
        ownerSessionId: identity.sessionId ?? null,
        filePath: dependencies.watchStorePath,
        now: dependencies.now,
      });
      context.output.writeValue({ schema: "scout.provider-watches/v1", watches }, (value) => {
        if (value.watches.length === 0) return "No provider quota watches stored.";
        return value.watches
          .map((watch) => `${watch.id} · ${watch.status} · ${watch.providerId} ${watch.when.remainingAtLeast !== undefined ? ">=" : "<="} ${watch.when.remainingAtLeast ?? watch.when.remainingBelow}% · "${watch.note}"`)
          .join("\n");
      });
      return;
    }
    const result = await executeProvidersAction(
      options.mode === "cancel"
        ? { unwatch: options.cancelId, refresh: options.forceRefresh }
        : {
            watch: {
              remainingBelow: options.remainingBelow,
              remainingAtLeast: options.remainingAtLeast,
              note: options.note!,
              ...(options.ttlMinutes !== undefined ? { ttlMinutes: options.ttlMinutes } : {}),
            },
            refresh: options.forceRefresh,
          },
      {
        env: context.env,
        readUsage: (readOpts) => readProviderUsage(context, { refresh: readOpts.refresh, ...dependencies }),
        now: dependencies.now,
        watchStorePath: dependencies.watchStorePath,
        identity: dependencies.executionIdentity,
      },
    );
    context.output.writeValue(result, renderProvidersActionText);
    return;
  }

  if (options.command === "usage" && options.allHosts) {
    const fleet = dependencies.readAllHostsUsage
      ? await dependencies.readAllHostsUsage(context)
      : await readProviderUsageAllHosts({
          brokerUrl: context.env.OPENSCOUT_BROKER_URL?.trim() || undefined,
          now: dependencies.now,
          locale: dependencies.locale,
          timeZone: dependencies.timeZone,
          readLocalUsage: () => readProviderUsage(context, { refresh: options.forceRefresh, ...dependencies }),
        });
    context.output.writeValue(fleet, renderFleetProviderUsageText);
    return;
  }

  const report = await readScopedUsage(options.forceRefresh, options.onHost);
  if (options.command === "usage") {
    context.output.writeValue(report, renderProviderUsageReport);
    return;
  }
  const map = buildProviderQuotaMap(report, { now: dependencies.now, role: options.role });
  context.output.writeValue(map, value => [renderQuotaNotice(report), "Account binding is not enforced; quota pools identify observations, not dispatch credentials.", renderQuotaPools(report), renderOrchestrationProviderMap(value)].join("\n\n"));
}

/** Provider-only client until the separately reviewed shared reader lands. */
/**
 * Quota as the Scout app shows it. The app reads each provider itself
 * (Claude's statusline, Codex session files, saved readings, and the other
 * subscriptions), so the CLI asks it first and falls back to the runtime's
 * passive observations only when the app is not answering.
 */
export async function readProviderUsage(
  context: ScoutCommandContext,
  options: ProvidersCommandDependencies & { refresh?: boolean } = {},
): Promise<ProviderUsageReport> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  const readApp = options.readApp ?? readAppQuota;
  // A refresh asks the app to read every provider again, which can be slow; its cached figures come next.
  let app = await readApp(context, Boolean(options.refresh), options.signal).catch((error) => {
    if (options.signal?.aborted) throw error;
    return null;
  });
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  if (app === null && options.refresh) {
    app = await readApp(context, false, options.signal).catch((error) => {
      if (options.signal?.aborted) throw error;
      return null;
    });
  }
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  const fromApp = app === null ? null : providerQuotaReadFromApp(app);
  if (fromApp) {
    return { ...buildProviderUsageReport(fromApp.read, options), origin: "app", statuses: fromApp.statuses };
  }
  const path = `/v1/provider-quotas?limit=200${options.refresh ? "&refresh=1" : ""}`;
  const payload = await (options.readJson ?? readProviderQuotaJson)<ProviderQuotaRead>(context, path, options.signal);
  if (options.refresh && payload.refresh !== "unsupported") throw new ScoutCliError("provider_quotas_invalid_response: passive runtime did not report refresh unsupported");
  return { ...buildProviderUsageReport(payload, options), origin: "runtime" };
}

/** GET the app's `/api/service-budgets` on this host. Null when it is not running or turns the token away. */
async function readAppQuota(
  context: Pick<ScoutCommandContext, "env">,
  refresh: boolean,
  signal?: AbortSignal,
): Promise<unknown | null> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  const token = readWebAuthToken(context.env);
  if (!token) return null;
  const port = context.env.OPENSCOUT_WEB_PORT?.trim() || String(resolveWebPort());
  const timeoutSignal = AbortSignal.timeout(refresh ? 20_000 : 15_000);
  const response = await fetch(`http://127.0.0.1:${port}/api/service-budgets${refresh ? "?refresh=1" : ""}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });
  return response.ok ? await response.json() : null;
}

type AppQuotaWindow = { label?: unknown; fill?: unknown; resetAt?: unknown; windowMs?: unknown; capturedAt?: unknown; source?: unknown };
type AppGauge = AppQuotaWindow & {
  id?: unknown; kind?: unknown; plan?: unknown; windows?: unknown;
  statusLabel?: unknown; detailLabel?: unknown; windowLabel?: unknown;
};

const positive = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * The app's gauges as the provider-quota read the CLI already renders: one
 * window per quota window, with its own reset, capture time and source.
 * Status-only providers come back as lines. Null when the body is not the app's.
 */
export function providerQuotaReadFromApp(body: unknown): { read: ProviderQuotaRead; statuses: ProviderStatusLine[] } | null {
  if (!body || typeof body !== "object") return null;
  const { generatedAt, gauges } = body as { generatedAt?: unknown; gauges?: unknown };
  const generated = positive(generatedAt);
  if (!generated || !Array.isArray(gauges)) return null;
  const windows: ProviderQuotaReadWindow[] = [];
  const statuses: ProviderStatusLine[] = [];
  for (const raw of gauges as AppGauge[]) {
    const provider = text(raw?.id);
    if (!provider) continue;
    if (raw.kind === "status") {
      const status = text(raw.statusLabel);
      if (status) statuses.push({ provider, label: provider, status, ...(text(raw.detailLabel) ? { detail: text(raw.detailLabel) } : {}) });
      continue;
    }
    if (raw.kind !== "quota") continue;
    const list = Array.isArray(raw.windows) && raw.windows.length ? raw.windows as AppQuotaWindow[] : [raw];
    for (const window of list) {
      const label = text(window.label) ?? "quota";
      const fill = typeof window.fill === "number" && Number.isFinite(window.fill) ? Math.max(0, Math.min(1, window.fill)) : undefined;
      if (fill === undefined) continue;
      const capturedAt = Math.min(generated, positive(window.capturedAt) ?? positive(raw.capturedAt) ?? generated);
      const resetAt = positive(window.resetAt);
      const windowMs = positive(window.windowMs);
      const plan = text(raw.plan);
      windows.push({
        id: `app:${provider}:${label}`,
        source: "provider_reported",
        provider,
        label,
        usedPercent: Math.round(fill * 1000) / 10,
        ...(resetAt ? { resetAt } : {}),
        ...(windowMs ? { windowMs } : {}),
        ...(plan ? { planType: plan } : {}),
        capturedAt,
        ageMs: generated - capturedAt,
        observationSource: text(window.source) ?? text(raw.source) ?? "Scout app",
      });
    }
  }
  return {
    read: {
      schema: "scout.provider-quotas/v1", generatedAt: generated,
      availability: windows.length ? "available" : "unknown", refresh: "not_requested",
      windows, coverage: { endpointsScanned: 0, truncated: false },
    },
    statuses,
  };
}

async function readProviderQuotaJson<T>(
  context: Pick<ScoutCommandContext, "env">,
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
  }
  const timeoutSignal = AbortSignal.timeout(10_000);
  try {
    return await requestScoutBrokerJson<T>(context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(), path, {
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) throw error;
    // No runtime API change in this consumer PR. Keep HTTP status even while
    // the existing error class has no response-body field.
    throw new ScoutCliError(`Provider quotas unavailable: HTTP ${error.status}`);
  }
}

/** Never feed duplicate provider IDs to a mapper whose Map would pick the last account. */
export function buildProviderQuotaMap(report: ProviderUsageReport, options: { now?: number; role?: OrchestrationRoleId | null } = {}) {
  if (!report.providers.length) throw new ScoutCliError("provider_quotas_unknown: no approved observed quota facts; unknown is not zero");
  if (report.coverage.truncated) throw new ScoutCliError("provider_quota_coverage_incomplete: map requires complete observation coverage");
  const seen = new Set<string>();
  for (const pool of report.providers) {
    if (seen.has(pool.routingProviderId)) throw new ScoutCliError(`provider_quota_pool_ambiguous: ${pool.routingProviderId}; inspect providers usage; per-pool map selection is unsupported`);
    seen.add(pool.routingProviderId);
    if (!pool.identity.endpointId || !pool.identity.accountId) throw new ScoutCliError("provider_quota_identity_unknown: map needs observed endpoint and account identity; user identity is not an account");
    if (pool.windows.some(window => window.freshness.stale)) throw new ScoutCliError("provider_quotas_stale: map cannot use stale observations; --refresh is unsupported");
  }
  const map = buildOrchestrationProviderMap({ ...report, providers: report.providers.map(pool => ({ ...pool, id: pool.routingProviderId })) }, options);
  const supported = new Set(map.models.map(model => model.route.providerId));
  if (report.providers.some(pool => !supported.has(pool.routingProviderId))) throw new ScoutCliError("provider_quota_provider_unsupported: no routing policy for an observed provider");
  return { ...map, quotaRead: report, quotaBasis: report.providers.map(pool => ({ providerId: pool.routingProviderId, poolId: pool.poolId, identity: pool.identity })),
    accountBinding: "not_enforced" as const };
}

function renderQuotaNotice(report: ProviderUsageReport): string {
  if (report.origin === "app") return "Read from the Scout app: the same figures it shows.";
  return [report.refresh === "unsupported" ? "Refresh unsupported: passive runtime observations only; no provider was polled." : "Passive runtime observations; refresh not requested.",
    ...(report.coverage.truncated ? ["Incomplete observation coverage; no completeness claim."] : [])].join("\n");
}

const displayIdentity = (value: string | null): string => value === null ? "(unknown)" : JSON.stringify(value);

function renderQuotaPools(report: ProviderUsageReport): string {
  return report.providers.map(pool => `${pool.label}${pool.plan ? ` · ${pool.plan}` : ""} · account ${displayIdentity(pool.identity.accountId)} · user ${displayIdentity(pool.identity.userId)} · endpoint ${displayIdentity(pool.identity.endpointId)} · session ${displayIdentity(pool.identity.sessionId)} · harness ${displayIdentity(pool.identity.harness)} · transport ${displayIdentity(pool.identity.transport)}`).join("\n");
}

export function renderProviderUsageReport(report: ProviderUsageReport): string {
  const notice = renderQuotaNotice(report);
  const statuses = (report.statuses ?? []).map(line => `${providerLabel(line.provider, null)} · ${line.status}${line.detail ? ` · ${line.detail}` : ""}`);
  if (report.origin === "app") {
    const out = [notice, `Provider usage · generated ${report.generatedAtLocal}`];
    for (const pool of report.providers) {
      out.push("", `${pool.label}${pool.plan ? ` · ${pool.plan}` : ""}`);
      for (const window of pool.windows) {
        out.push(`  ${window.label}  ${formatPercent(window.usedPercent)} used · ${formatPercent(window.percentRemaining)} remaining · resets ${window.resetAtLocal}${window.resetIn ? ` (${window.resetIn})` : ""}`);
        out.push(`      ${window.source} · updated ${window.freshness.label}${window.freshness.stale ? " · STALE" : ""}`);
      }
    }
    if (statuses.length) out.push("", ...statuses);
    if (!report.providers.length && !statuses.length) out.push("", "The app has no quota readings yet. Unknown is not zero.");
    return out.join("\n");
  }
  if (report.availability === "unknown") return `${notice}\n\nProvider quota availability unknown: no approved observations are available. Unknown is not zero.\nOpen a provider session that reports quota metadata; --refresh cannot poll it.`;
  const windowCount = report.providers.reduce((count, provider) => count + provider.windows.length, 0);
  const lines = [notice, `Provider usage · ${windowCount} ${windowCount === 1 ? "window" : "windows"} · generated ${report.generatedAtLocal}`,
    ...(report.availability === "stale" ? ["Stale observations only; these are historical facts, not current capacity."] : [])];
  for (const pool of report.providers) {
    lines.push("", renderQuotaPools({ ...report, providers: [pool] }));
    for (const window of pool.windows) {
      lines.push(`  ${window.label}  ${formatPercent(window.usedPercent)} used · ${formatPercent(window.percentRemaining)} remaining · resets ${window.resetAtLocal}${window.resetIn ? ` (${window.resetIn})` : ""}`);
      lines.push(`      ${window.source} · updated ${window.freshness.label}${window.freshness.stale ? " · STALE (historical observation)" : ""}`);
    }
  }
  return lines.join("\n");
}

function formatPercent(percent: number): string {
  return `${Number.isInteger(percent) ? percent.toFixed(0) : percent.toFixed(1)}%`;
}
