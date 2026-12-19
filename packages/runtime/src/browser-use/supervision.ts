/**
 * Unifies Browser Use with Scout Computer's virtual agent space, live PiP preview,
 * and floating supervision HUD.
 *
 * - Default for managed Chrome (`scout-native`): `screen: "agent"` — opens a
 *   scoped `agent-screen` lease with live PiP preview, positions managed Chrome
 *   onto the virtual display's bounds (leaving the operator's personal Chrome,
 *   monitors, and pointer untouched), and streams activity notes to the HUD.
 * - Explicit exception (`screen: "live"`, `mode: "regular"`, or `scout-companion`):
 *   runs in user space without moving windows to the virtual display.
 * - Graceful degradation: if Scout Computer is offline, unsupported, or waiting
 *   for consent, browser actions still succeed without blocking.
 */
import type {
  BrowserActionRequest,
  BrowserAdapterId,
  BrowserReceipt,
  BrowserScreenSpace,
  BrowserSupervisionReceipt,
  BrowserWindowBounds,
} from "@openscout/protocol";
import { createScoutComputerClient, type ScoutComputerClient } from "../computer-use/index.js";

export type BrowserSupervisionPreparation = {
  screen: BrowserScreenSpace;
  windowBounds?: BrowserWindowBounds;
  supervision: BrowserSupervisionReceipt;
};

export interface BrowserSupervisionController {
  prepare(
    request: BrowserActionRequest,
    adapterId: BrowserAdapterId,
  ): Promise<BrowserSupervisionPreparation>;
  record(
    request: BrowserActionRequest,
    receipt: BrowserReceipt,
    prepared: BrowserSupervisionPreparation,
  ): Promise<BrowserReceipt>;
  release(driverId: string, outcome?: string, profile?: string): Promise<void>;
}

const READ_ONLY_NO_HUD_ACTIONS = new Set(["profiles", "companion_status"]);

export function resolveBrowserScreenSpace(
  request: BrowserActionRequest,
  adapterId: BrowserAdapterId,
  env: Record<string, string | undefined> = process.env,
): BrowserScreenSpace {
  if (request.screen === "agent" || request.screen === "live") {
    return request.screen;
  }
  if (request.mode === "regular" || request.mode === "companion") {
    return "live";
  }
  if (request.profileScope === "scout-scoped" || request.profileScope === "personal") {
    return "live";
  }
  const envDefault = env.SCOUT_BROWSER_SCREEN?.trim().toLowerCase();
  if (envDefault === "live" || envDefault === "direct") {
    return "live";
  }
  if (envDefault === "agent") {
    return "agent";
  }
  if (adapterId === "scout-native") {
    return "agent";
  }
  return "live";
}

function hostLabelForUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url.slice(0, 60);
  }
}

export function formatBrowserSupervisionNote(
  request: BrowserActionRequest,
  receipt?: Pick<BrowserReceipt, "url" | "title">,
): string {
  const host = hostLabelForUrl(receipt?.url ?? request.url);
  switch (request.action) {
    case "open":
      return host ? `Browsing ${host}` : "Opening managed browser";
    case "click":
      return request.label
        ? `Clicking "${request.label}"`
        : request.selector
          ? `Clicking ${request.selector}`
          : "Clicking on page";
    case "fill":
      return request.label
        ? `Filling "${request.label}"`
        : request.selector
          ? `Filling ${request.selector}`
          : "Filling form field";
    case "snapshot":
      return host ? `Inspecting ${host}` : "Inspecting page";
    case "screenshot":
      return host ? `Capturing ${host}` : "Capturing page screenshot";
    case "resize":
      return request.viewport
        ? `Resizing browser (${request.viewport.width}x${request.viewport.height})`
        : "Resetting browser viewport";
    case "tabs":
      return "Listing browser tabs";
    case "close":
      return request.scope === "browser" ? "Closing managed browser" : "Closing browser tab";
    default:
      return host ? `Browser · ${host}` : `Browser · ${request.action}`;
  }
}

function parseFiniteInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }
  return null;
}

export function extractAgentScreenBounds(data: unknown): BrowserWindowBounds | undefined {
  if (!data || typeof data !== "object") return undefined;
  const record = data as Record<string, unknown>;
  const x = parseFiniteInt(record.originX);
  const y = parseFiniteInt(record.originY);
  const width = parseFiniteInt(record.width);
  const height = parseFiniteInt(record.height);
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) {
    return undefined;
  }
  return { x, y, width, height };
}

type HeldBrowserSupervision = {
  key: string;
  driverId: string;
  profile: string;
  leaseId: string;
  screen: BrowserScreenSpace;
  screenId?: string;
  pip: boolean;
  windowBounds?: BrowserWindowBounds;
  acquiredAt: number;
  lastActivityAt: number;
  maxExpiresAt: number;
};

const FALLBACK_IDLE_MS = 90_000;
const FALLBACK_MAX_MS = 10 * 60_000;
const FALLBACK_MAX_CONCURRENT = 4;

export function targetBundleIdForBrowser(adapterId: BrowserAdapterId): string | undefined {
  switch (adapterId) {
    case "scout-native":
      return "com.google.Chrome";
    case "scout-safari":
      return "com.apple.Safari";
    default:
      return undefined;
  }
}

export function createComputerBrowserSupervision(
  options: {
    client?: ScoutComputerClient;
    createClient?: () => ScoutComputerClient;
    /** How long to wait for operator consent on first run before falling back. */
    consentWaitMs?: number;
    /** Poll interval while waiting for operator consent. */
    consentPollMs?: number;
    /** Cooldown after Scout Computer reports unreachable before retrying driveBegin. */
    unavailableBackoffMs?: number;
    /** Idle auto-release limit for in-process fallback leases (ms). */
    idleMs?: number;
    /** Hard max lifetime for in-process fallback leases (ms). Default 10 minutes. */
    maxMs?: number;
    /** Parallel cap for in-process fallback leases. Default 4. */
    maxConcurrent?: number;
    /** Clock injection for deterministic unit tests. */
    now?: () => number;
  } = {},
): BrowserSupervisionController {
  let sharedClient: ScoutComputerClient | null = options.client ?? null;
  const heldByKey = new Map<string, HeldBrowserSupervision>();
  const runtimeManagedKeys = new Set<string>();
  let runtimeBrowserLeaseSupported: boolean | null = null;
  const consentWaitMs = options.consentWaitMs ?? 30_000;
  const consentPollMs = options.consentPollMs ?? 500;
  const unavailableBackoffMs = options.unavailableBackoffMs ?? 20_000;
  const idleMs = options.idleMs ?? FALLBACK_IDLE_MS;
  const maxMs = options.maxMs ?? FALLBACK_MAX_MS;
  const maxConcurrent = options.maxConcurrent ?? FALLBACK_MAX_CONCURRENT;
  const now = options.now ?? (() => Date.now());
  let unavailableUntilMs = 0;
  let lastUnavailableReason =
    "Scout Computer is not running; browser ran directly over CDP. Run 'scout computer start' for Virtual Agent Space, or pass screen='live' (direct=true) to skip this check.";

  const leaseKey = (driverId: string, profile?: string): string =>
    `${driverId.trim() || "scout-cli"}::${profile?.trim() || "default"}`;

  const getClient = (): ScoutComputerClient => {
    if (!sharedClient) {
      sharedClient = (options.createClient ?? createScoutComputerClient)();
    }
    return sharedClient;
  };

  async function releaseLocalEntry(held: HeldBrowserSupervision, outcome = "done", summary?: string): Promise<void> {
    heldByKey.delete(held.key);
    const client = getClient();
    if (held.screenId) {
      await client.layerClose({ leaseId: held.leaseId, screenId: held.screenId }).catch(() => {});
    }
    await client.driveRelease({
      leaseId: held.leaseId,
      outcome,
      ...(summary ? { summary } : {}),
    }).catch(() => {});
  }

  async function sweepLocalLeases(): Promise<void> {
    for (const held of [...heldByKey.values()]) {
      if (heldByKey.get(held.key) !== held) continue;
      const at = now();
      if (at >= held.maxExpiresAt) {
        await releaseLocalEntry(held, "done", "max_ttl_reached");
      } else if (at - held.lastActivityAt >= idleMs) {
        // A paused screen is in the operator's hands, so the agent's silence means nothing.
        const idleSince = held.lastActivityAt;
        const status = held.screenId
          ? await getClient().layerStatus({ leaseId: held.leaseId, screenId: held.screenId }).catch(() => null)
          : null;
        if (heldByKey.get(held.key) !== held) continue;
        const checkedAt = now();
        if (checkedAt >= held.maxExpiresAt) {
          await releaseLocalEntry(held, "done", "max_ttl_reached");
        } else if (held.lastActivityAt !== idleSince) {
          continue;
        } else if (status?.active && status.handoff?.paused === "true") {
          held.lastActivityAt = checkedAt;
        } else {
          await releaseLocalEntry(held, "done", "idle_timeout");
        }
      }
    }
  }

  async function releaseDriver(driverId: string, outcome = "done", profile?: string): Promise<void> {
    const client = getClient();
    const normalizedOutcome = outcome === "failed" || outcome === "cancelled" ? outcome : "done";
    const keyPrefix = `${driverId.trim() || "scout-cli"}::`;
    const exactKey = profile ? leaseKey(driverId, profile) : undefined;

    if (client.browserLeaseRelease && runtimeBrowserLeaseSupported !== false) {
      const targets = exactKey
        ? [profile]
        : [...runtimeManagedKeys]
            .filter((k) => k.startsWith(keyPrefix))
            .map((k) => k.slice(keyPrefix.length));
      const profilesToRelease = targets.length > 0 ? targets : [profile];
      for (const p of profilesToRelease) {
        const res = await client.browserLeaseRelease({
          driverId,
          ...(p && p !== "default" ? { profile: p } : {}),
          outcome: normalizedOutcome,
        }).catch(() => null);
        if (res?.unsupported) {
          runtimeBrowserLeaseSupported = false;
          break;
        }
        runtimeManagedKeys.delete(leaseKey(driverId, p));
      }
    }

    for (const held of [...heldByKey.values()]) {
      if (exactKey ? held.key === exactKey : held.key.startsWith(keyPrefix)) {
        await releaseLocalEntry(held, normalizedOutcome);
      }
    }
  }

  return {
    async prepare(
      request: BrowserActionRequest,
      adapterId: BrowserAdapterId,
    ): Promise<BrowserSupervisionPreparation> {
      const screen = resolveBrowserScreenSpace(request, adapterId);
      const pip = request.pip ?? (screen === "agent");
      const note = formatBrowserSupervisionNote(request);
      const key = leaseKey(request.driverId, request.profile);

      if (READ_ONLY_NO_HUD_ACTIONS.has(request.action)) {
        return {
          screen,
          supervision: { screen, active: false },
        };
      }

      const client = getClient();

      if (screen !== "agent") {
        // Explicit user-space exception: if this driver previously held a virtual
        // agent screen, update the HUD note if active, but never pull Chrome back
        // onto the virtual display.
        if (runtimeManagedKeys.has(key) && client.browserLeaseNote && runtimeBrowserLeaseSupported !== false) {
          await client.browserLeaseNote({
            driverId: request.driverId,
            ...(request.profile ? { profile: request.profile } : {}),
            note: `${note} (live)`,
          }).catch(() => {});
          return {
            screen,
            supervision: {
              screen,
              active: true,
              pip: false,
              note: `${note} (live)`,
            },
          };
        }
        const existing = heldByKey.get(key);
        if (existing) {
          existing.lastActivityAt = now();
          await client.driveNote({ leaseId: existing.leaseId, line: `${note} (live)` }).catch(() => {});
          return {
            screen,
            supervision: {
              screen,
              active: true,
              leaseId: existing.leaseId,
              pip: false,
              note: `${note} (live)`,
            },
          };
        }
        return {
          screen,
          supervision: { screen, active: false, note },
        };
      }

      if (unavailableBackoffMs > 0 && now() < unavailableUntilMs) {
        return {
          screen,
          supervision: {
            screen,
            active: false,
            pip,
            note,
            reason: lastUnavailableReason,
          },
        };
      }

      const browserBundleId = targetBundleIdForBrowser(adapterId);

      // Prefer the runtime-owned browser supervision lease so short-lived CLI calls
      // and multiple MCP sessions reuse one lease + Agent Screen with idle/max TTLs.
      if (client.browserLeaseAcquire && runtimeBrowserLeaseSupported !== false) {
        const acquired = await client.browserLeaseAcquire({
          driverId: request.driverId,
          ...(request.profile ? { profile: request.profile } : {}),
          ...(browserBundleId ? { targetBundleId: browserBundleId } : {}),
          note,
          pip,
          consentWaitMs,
        }).catch(() => null);

        if (acquired?.unsupported) {
          runtimeBrowserLeaseSupported = false;
        } else if (acquired?.ok && acquired.leaseId) {
          runtimeBrowserLeaseSupported = true;
          unavailableUntilMs = 0;
          runtimeManagedKeys.add(key);
          return {
            screen: "agent",
            windowBounds: acquired.windowBounds,
            supervision: {
              screen: "agent",
              active: true,
              leaseId: acquired.leaseId,
              screenId: acquired.screenId,
              pip: acquired.pip ?? pip,
              note,
              ...(acquired.windowBounds ? { windowBounds: acquired.windowBounds } : {}),
            },
          };
        } else {
          const rawReason = acquired?.error ?? "";
          const errorCode = acquired?.code;
          const unreachable = !acquired
            || errorCode === "host_agent_unavailable"
            || errorCode === "host_agent_unsupported"
            || /host_agent_unavailable|not reachable|not running|offline|ECONNREFUSED/i.test(rawReason);
          const reason = unreachable
            ? "Scout Computer is not running; browser ran directly over CDP. Run 'scout computer start' for Virtual Agent Space, or pass screen='live' (direct=true) to skip this check."
            : (rawReason || lastUnavailableReason);
          if (unreachable && unavailableBackoffMs > 0) {
            unavailableUntilMs = now() + unavailableBackoffMs;
            lastUnavailableReason = reason;
          }
          return {
            screen,
            supervision: {
              screen,
              active: false,
              ...(acquired?.leaseId ? { leaseId: acquired.leaseId } : {}),
              ...(acquired?.consent ? { consent: acquired.consent } : {}),
              pip,
              note,
              reason,
            },
          };
        }
      }

      // Fallback in-process supervision (older daemon or injected test client).
      await sweepLocalLeases();
      let held = heldByKey.get(key);

      if (!held) {
        if (heldByKey.size >= maxConcurrent) {
          return {
            screen,
            supervision: {
              screen,
              active: false,
              pip,
              note,
              reason: `At parallel browser supervision lease limit (${heldByKey.size}/${maxConcurrent}). Close an open browser session before starting another.`,
            },
          };
        }
        const targets = browserBundleId ? [browserBundleId, "agent-screen"] : ["agent-screen"];
        const begin = await client.driveBegin({
          task: note,
          agent: request.driverId,
          targets,
          tiers: ["read", "act"],
          screen: "agent",
          mode: "background",
        }).catch(() => null);

        if (!begin?.ok || !begin.leaseId) {
          const rawReason = begin?.error ?? "";
          const errorCode = (begin?.data as { code?: unknown } | undefined)?.code;
          const unreachable = !begin
            || errorCode === "host_agent_unavailable"
            || errorCode === "host_agent_unsupported"
            || /host_agent_unavailable|not reachable|not running|offline|ECONNREFUSED/i.test(rawReason);
          const reason = unreachable
            ? "Scout Computer is not running; browser ran directly over CDP. Run 'scout computer start' for Virtual Agent Space, or pass screen='live' (direct=true) to skip this check."
            : (rawReason || lastUnavailableReason);
          if (unreachable && unavailableBackoffMs > 0) {
            unavailableUntilMs = now() + unavailableBackoffMs;
            lastUnavailableReason = reason;
          }
          return {
            screen,
            supervision: {
              screen,
              active: false,
              pip,
              note,
              reason,
            },
          };
        }
        unavailableUntilMs = 0;

        let consent = typeof (begin.data as { consent?: unknown } | undefined)?.consent === "string"
          ? (begin.data as { consent: string }).consent
          : "active";
        if (consent === "pending" && consentWaitMs > 0) {
          const deadline = Date.now() + consentWaitMs;
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, consentPollMs));
            const status = await client.driveStatus().catch(() => null);
            const match = status?.leases?.find((entry) => entry.leaseId === begin.leaseId);
            if (!match) {
              consent = "denied";
              break;
            }
            if (match.status === "driving") {
              consent = "active";
              break;
            }
            if (match.status !== "pending") {
              consent = match.status ?? "ended";
              break;
            }
          }
        }
        if (consent !== "active") {
          return {
            screen,
            supervision: {
              screen,
              active: false,
              leaseId: begin.leaseId,
              pip,
              consent,
              note,
              reason: consent === "denied"
                ? "Operator declined the virtual agent screen request."
                : "Waiting for operator approval to open the virtual agent screen.",
            },
          };
        }

        const opened = await client.layerOpen({
          leaseId: begin.leaseId,
          pip,
        }).catch(() => null);

        if (!opened?.ok) {
          // Roll back the begun lease so a failed layerOpen never leaves an orphaned lease.
          await client.driveRelease({
            leaseId: begin.leaseId,
            outcome: "failed",
            summary: "layer_open_failed",
          }).catch(() => {});
          return {
            screen,
            supervision: {
              screen,
              active: false,
              pip,
              note,
              reason: opened?.error ?? "Could not open the virtual agent screen; released the browser lease.",
            },
          };
        }

        const openData = opened.data && typeof opened.data === "object"
          ? (opened.data as Record<string, unknown>)
          : undefined;
        const screenId = typeof openData?.screenId === "string" ? openData.screenId : undefined;
        const windowBounds = extractAgentScreenBounds(openData);
        const at = now();

        held = {
          key,
          driverId: request.driverId,
          profile: request.profile?.trim() || "default",
          leaseId: begin.leaseId,
          screen: "agent",
          screenId,
          pip,
          windowBounds,
          acquiredAt: at,
          lastActivityAt: at,
          maxExpiresAt: at + maxMs,
        };
        heldByKey.set(key, held);
      } else {
        held.lastActivityAt = now();
        await client.driveNote({ leaseId: held.leaseId, line: note }).catch(() => {});
      }

      return {
        screen: "agent",
        windowBounds: held.windowBounds,
        supervision: {
          screen: "agent",
          active: true,
          leaseId: held.leaseId,
          screenId: held.screenId,
          pip: held.pip,
          note,
          ...(held.windowBounds ? { windowBounds: held.windowBounds } : {}),
        },
      };
    },

    async record(
      request: BrowserActionRequest,
      receipt: BrowserReceipt,
      prepared: BrowserSupervisionPreparation,
    ): Promise<BrowserReceipt> {
      const key = leaseKey(request.driverId, request.profile);
      const note = formatBrowserSupervisionNote(request, receipt);
      const client = getClient();
      if (receipt.ok) {
        if (runtimeManagedKeys.has(key) && client.browserLeaseNote && runtimeBrowserLeaseSupported !== false) {
          await client.browserLeaseNote({
            driverId: request.driverId,
            ...(request.profile ? { profile: request.profile } : {}),
            note,
          }).catch(() => {});
        } else {
          const held = heldByKey.get(key);
          if (held) {
            held.lastActivityAt = now();
            await client.driveNote({ leaseId: held.leaseId, line: note }).catch(() => {});
          }
        }
      }
      if (request.action === "close" && request.scope === "browser") {
        await releaseDriver(request.driverId, receipt.ok ? "done" : "failed", request.profile);
      }
      return {
        ...receipt,
        screen: prepared.screen,
        supervision: {
          ...prepared.supervision,
          note,
        },
      };
    },

    release: releaseDriver,
  };
}
