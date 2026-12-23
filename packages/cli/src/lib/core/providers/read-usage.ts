import type { ProviderQuotaRead, ProviderQuotaReadWindow } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import { readWebAuthToken, resolveWebPort } from "@openscout/runtime/local-config";

import { ScoutCliError } from "../../shared/errors.ts";
import {
  buildProviderUsageReport,
  type ProviderStatusLine,
  type ProviderUsageFormatOptions,
  type ProviderUsageReport,
} from "./usage-report.ts";

export type ProviderUsageEnvContext = {
  env: NodeJS.ProcessEnv;
};

export type ReadProviderUsageOptions<TContext extends ProviderUsageEnvContext = ProviderUsageEnvContext> =
  ProviderUsageFormatOptions & {
    refresh?: boolean;
    signal?: AbortSignal;
    /** Reads the Scout app's quota (`/api/service-budgets`). Null when the app is not answering. */
    readApp?: (context: TContext, refresh: boolean, signal?: AbortSignal) => Promise<unknown | null>;
    readJson?: <T>(context: TContext, path: string, signal?: AbortSignal) => Promise<T>;
  };

/**
 * Quota as the Scout app shows it. The app reads each provider itself
 * (Claude's statusline, Codex session files, saved readings, and the other
 * subscriptions), so the CLI asks it first and falls back to the runtime's
 * passive observations only when the app is not answering.
 */
export async function readProviderUsage<TContext extends ProviderUsageEnvContext>(
  context: TContext,
  options: ReadProviderUsageOptions<TContext> = {},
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
  if (options.refresh && payload.refresh !== "unsupported") {
    throw new ScoutCliError("provider_quotas_invalid_response: passive runtime did not report refresh unsupported");
  }
  return { ...buildProviderUsageReport(payload, options), origin: "runtime" };
}

/** GET the app's `/api/service-budgets` on this host. Null when it is not running or turns the token away. */
async function readAppQuota(
  context: ProviderUsageEnvContext,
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
      schema: "scout.provider-quotas/v1",
      generatedAt: generated,
      availability: windows.length ? "available" : "unknown",
      refresh: "not_requested",
      windows,
      coverage: { endpointsScanned: 0, truncated: false },
    },
    statuses,
  };
}

export async function readProviderQuotaJson<T>(
  context: ProviderUsageEnvContext,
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
    throw new ScoutCliError(`Provider quotas unavailable: HTTP ${error.status}`);
  }
}
