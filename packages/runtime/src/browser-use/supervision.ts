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
 * - Three cases, kept apart. Direct browsing the caller chose (`screen: "live"`)
 *   always runs. A required agent screen (`screen: "agent"`) runs there or not at
 *   all. The default is optional supervision: with Scout Computer offline or full
 *   the action runs directly and the receipt says so. A refusal, an unanswered
 *   request or a pause is the operator's answer, so it stops the action in both.
 */
import type {
  BrowserActionRequest,
  BrowserAdapterId,
  BrowserReceipt,
  BrowserScreenSpace,
  BrowserSupervisionReceipt,
  BrowserWindowBounds,
} from "@openscout/protocol";
import { createScoutComputerClient, readComputerLease, type ScoutComputerClient } from "../computer-use/index.js";

/** Why an action was not sent to the browser. */
export type BrowserSupervisionStop = {
  code: `agent_screen_${AgentScreenProblemKind}`;
  error: string;
  next: string;
  retryable: boolean;
  /** The host's or the runtime's own code, when it gave one. */
  cause?: string;
};

export type BrowserSupervisionPreparation = {
  /** Set when the action must not run. The adapter is then never called. */
  stop?: BrowserSupervisionStop;
  /** The action must not run unless the window is on the agent screen. */
  requireAgentScreen?: boolean;
  /** Keep the browser in the background unless the request says otherwise. */
  background?: boolean;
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

/** The caller, or the host's settings, asked for the agent screen by name rather than getting it by default. */
export function isAgentScreenRequired(
  request: BrowserActionRequest,
  adapterId: BrowserAdapterId = "scout-native",
  env: Record<string, string | undefined> = process.env,
): boolean {
  return resolveBrowserScreenSpace(request, adapterId, env) === "agent"
    && (request.screen === "agent" || env.SCOUT_BROWSER_SCREEN?.trim().toLowerCase() === "agent");
}

type AgentScreenProblemKind = "refused" | "pending" | "paused" | "unavailable" | "unsupported" | "not_placed";

type AgentScreenProblem = {
  kind: AgentScreenProblemKind;
  reason: string;
  next?: string;
  /** The runtime's own word on whether the same request may be sent again. */
  retryable?: boolean;
  cause?: string;
  leaseId?: string;
  consent?: string;
};

/** Codes that say the agent screen cannot be offered now. None of them is an answer from the operator or policy. */
const UNAVAILABLE_CODES = new Set([
  "host_agent_unavailable", "host_agent_unsupported", "host_agent_starting", "host_agent_not_installed", "host_agent_busy", "host_agent_closed",
  "helper_failed", "helper_limit", "agent_screen_not_ready", "browser_lease_limit",
]);
/** The operator has not answered, or whether they were asked is not known. */
const PENDING_CODES = new Set(["consent_pending", "lease_pending", "prompt_limit", "nobody_present", "runtime_timeout", "host_agent_timeout"]);

/** An unknown code counts as a refusal: something the host would not do is not permission to do it another way. */
function problemKind(code: string | undefined, reason: string): AgentScreenProblemKind {
  if (code === "screen_paused") return "paused";
  if (code && PENDING_CODES.has(code)) return "pending";
  if (code) return UNAVAILABLE_CODES.has(code) ? "unavailable" : "refused";
  return /not reachable|not running|offline|ECONNREFUSED/i.test(reason) ? "unavailable" : "refused";
}

const PROBLEM_NEXT: Readonly<Record<AgentScreenProblemKind, string>> = {
  refused: "Do not reach the page another way. Tell the operator what was refused and let them decide.",
  pending: "Wait for the operator. Do not reach the page another way while they have not answered.",
  paused: "The operator has the screen. Wait until they hand it back, then look at the page again before acting.",
  unavailable: "Run 'scout computer start' and try again. Direct browsing is a separate choice: pass screen='live' (direct=true) only if the task allows it.",
  unsupported: "Use managed Chrome (adapter 'scout-native', mode 'managed') for the agent screen. Direct browsing is a separate choice: pass screen='live' (direct=true) only if the task allows it.",
  not_placed: "Check the agent screen with scua_layer_status, then open the page again.",
};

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
  let lastUnavailableReason = "Scout Computer is not reachable.";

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
      const required = isAgentScreenRequired(request, adapterId);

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
              delivery: "direct",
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
              delivery: "direct",
              active: true,
              leaseId: existing.leaseId,
              pip: false,
              note: `${note} (live)`,
            },
          };
        }
        return {
          screen,
          supervision: { screen, delivery: "direct", active: false, note },
        };
      }

      /** The agent screen cannot be used. Stops the action, or lets optional supervision go without it. */
      const without = (problem: AgentScreenProblem): BrowserSupervisionPreparation => {
        const { kind, cause } = problem;
        const answered = kind === "refused" || kind === "pending" || kind === "paused";
        const supervision = {
          active: false,
          ...(problem.leaseId ? { leaseId: problem.leaseId } : {}),
          ...(problem.consent ? { consent: problem.consent } : {}),
          note,
        };
        if (answered || required) {
          const error = `${problem.reason} The browser action was not run.`;
          return {
            screen: "agent",
            stop: {
              code: `agent_screen_${kind}`,
              error,
              next: problem.next ?? PROBLEM_NEXT[kind],
              retryable: problem.retryable ?? (kind !== "refused" && kind !== "unsupported"),
              ...(cause ? { cause } : {}),
            },
            supervision: { screen: "agent", delivery: "none", ...supervision, reason: error },
          };
        }
        return {
          screen: "live",
          // Optional supervision went missing; that is no reason to take the operator's focus.
          background: true,
          supervision: {
            screen: "live",
            requestedScreen: "agent",
            delivery: "direct",
            ...supervision,
            reason: `${problem.reason} The browser ran directly, not on the agent screen. Run 'scout computer start' for the agent screen, or pass screen='live' (direct=true) to skip this check.`,
          },
        };
      };

      /** The lease is held. Only a screen with known bounds can have a window put on it. */
      const onAgentScreen = async (lease: {
        leaseId: string; screenId?: string; pip: boolean; windowBounds?: BrowserWindowBounds;
      }): Promise<BrowserSupervisionPreparation> => {
        if (!lease.windowBounds) {
          const problem = { kind: "unavailable" as const, cause: "missing_bounds", reason: "Scout Computer opened an agent screen but did not say where it is." };
          if (required) await releaseDriver(request.driverId, "failed", request.profile ?? "default");
          const prepared = without(problem);
          return required ? prepared : {
            ...prepared,
            supervision: { ...prepared.supervision, active: true, leaseId: lease.leaseId, screenId: lease.screenId, pip: lease.pip },
          };
        }
        return {
          screen: "agent",
          windowBounds: lease.windowBounds,
          ...(required ? { requireAgentScreen: true } : {}),
          supervision: {
            screen: "agent",
            active: true,
            leaseId: lease.leaseId,
            screenId: lease.screenId,
            pip: lease.pip,
            note,
            windowBounds: lease.windowBounds,
          },
        };
      };

      // Closing puts nothing in front of the operator, so it never asks for a screen.
      if (request.action === "close") {
        return { screen, supervision: { screen, active: runtimeManagedKeys.has(key) || heldByKey.has(key), note } };
      }

      if (adapterId !== "scout-native" || request.mode === "regular") {
        return without({
          kind: "unsupported",
          reason: request.mode === "regular"
            ? "Normal Chrome runs on the operator's screen and cannot be put on the agent screen."
            : `The ${adapterId} adapter cannot run on the agent screen.`,
        });
      }

      // A recent outage may be reused only where running directly is allowed anyway.
      if (!required && unavailableBackoffMs > 0 && now() < unavailableUntilMs) {
        return without({ kind: "unavailable", reason: lastUnavailableReason });
      }
      const refusedBy = (code: string | undefined, reason: string, more: Omit<Partial<AgentScreenProblem>, "kind" | "reason" | "cause"> = {}) => {
        const kind = problemKind(code, reason);
        // Only an outage is remembered. A full host may have room again at once.
        const offline = kind === "unavailable" && (!code || code.startsWith("host_agent_"));
        if (offline && unavailableBackoffMs > 0) {
          unavailableUntilMs = now() + unavailableBackoffMs;
          lastUnavailableReason = reason;
        }
        return without({ kind, reason, ...(code ? { cause: code } : {}), ...more });
      };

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
          return onAgentScreen({
            leaseId: acquired.leaseId,
            screenId: acquired.screenId,
            pip: acquired.pip ?? pip,
            windowBounds: acquired.windowBounds,
          });
        } else {
          return refusedBy(
            acquired ? acquired.code : "host_agent_unavailable",
            acquired ? acquired.error ?? "Scout Computer refused the agent screen without a reason." : "Scout Computer is not reachable.",
            {
              ...(acquired?.leaseId ? { leaseId: acquired.leaseId } : {}),
              ...(acquired?.consent ? { consent: acquired.consent } : {}),
              ...(acquired?.next ? { next: acquired.next } : {}),
              ...(acquired?.retryable === false ? { retryable: false } : {}),
            },
          );
        }
      }

      // Fallback in-process supervision (older daemon or injected test client).
      await sweepLocalLeases();
      let held = heldByKey.get(key);

      if (!held) {
        if (heldByKey.size >= maxConcurrent) {
          return refusedBy("browser_lease_limit", `${heldByKey.size} browser sessions already hold an agent screen, which is the limit here (${maxConcurrent}). Close one before starting another.`);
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
          const data = begin?.data as { code?: unknown; next?: unknown } | undefined;
          return refusedBy(
            begin ? (typeof data?.code === "string" ? data.code : undefined) : "host_agent_unavailable",
            begin ? begin.error ?? "Scout Computer refused the agent screen without a reason." : "Scout Computer is not reachable.",
            typeof data?.next === "string" ? { next: data.next } : {},
          );
        }
        unavailableUntilMs = 0;

        let consent = typeof (begin.data as { consent?: unknown } | undefined)?.consent === "string"
          ? (begin.data as { consent: string }).consent
          : "active";
        let ended: { reason: string; next?: string } | undefined;
        if (consent === "pending" && consentWaitMs > 0) {
          const deadline = Date.now() + consentWaitMs;
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, consentPollMs));
            const status = await client.driveStatus().catch(() => null);
            // A failed or partial read says nothing about the operator's answer.
            if (!status?.connected) continue;
            const match = status.leases.find((entry) => entry.leaseId === begin.leaseId)
              ?? status.recentlyEnded?.find((entry) => entry.leaseId === begin.leaseId);
            if (!match && status.incomplete) continue;
            const reading = match ? readComputerLease(match) : undefined;
            if (reading?.state === "pending") continue;
            if (reading?.state === "live") {
              consent = "active";
              break;
            }
            consent = "ended";
            ended = reading?.state === "ended"
              ? { reason: reading.detail, next: reading.next }
              : { reason: reading?.detail ?? "The request for an agent screen ended, and how is not known." };
            break;
          }
        }
        if (consent !== "active") {
          return without({
            kind: ended ? "refused" : "pending",
            reason: ended?.reason ?? "The operator has not answered the request for an agent screen.",
            ...(ended?.next ? { next: ended.next } : {}),
            leaseId: begin.leaseId,
            consent,
          });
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
          const code = (opened?.data as { code?: unknown } | undefined)?.code;
          const kind = typeof code === "string" ? problemKind(code, "") : "unavailable";
          return without({
            kind,
            reason: opened?.error ?? "Could not open the agent screen; released the browser lease.",
            ...(typeof code === "string" ? { cause: code } : {}),
          });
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
        const layer = held.screenId
          ? await client.layerStatus({ leaseId: held.leaseId, screenId: held.screenId }).catch(() => null)
          : null;
        if (layer?.active && layer.handoff?.paused === "true") {
          return refusedBy(
            "screen_paused",
            "The operator paused the agent screen.",
            { leaseId: held.leaseId, next: "Wait for the operator to hand the screen back before acting again." },
          );
        }
        const heldLeaseId = held.leaseId;
        const noted = await client.driveNote({ leaseId: heldLeaseId, line: note }).catch(() => null);
        if (noted && !noted.ok) {
          const status = await client.driveStatus().catch(() => null);
          const match = status?.connected
            ? status.leases.find((entry) => entry.leaseId === heldLeaseId)
              ?? status.recentlyEnded?.find((entry) => entry.leaseId === heldLeaseId)
            : undefined;
          const reading = match ? readComputerLease(match) : undefined;
          if (reading?.state === "ended") {
            heldByKey.delete(key);
            return refusedBy(reading.code, reading.detail, {
              leaseId: heldLeaseId,
              next: reading.next,
              retryable: false,
            });
          }
        }
        held.lastActivityAt = now();
      }

      return onAgentScreen(held);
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
      const { windowPlacement, ...shown } = receipt;
      const supervision = { ...prepared.supervision, note };
      if (prepared.screen !== "agent" || !windowPlacement) return { ...shown, screen: prepared.screen, supervision };
      if (windowPlacement === "agent_screen") {
        return { ...shown, screen: "agent", supervision: { ...supervision, delivery: "agent_screen" } };
      }
      // The adapter looked, and the window is not on the agent screen.
      const reason = "The browser window could not be put on the agent screen.";
      return prepared.requireAgentScreen
        ? { ...shown, screen: "agent", supervision: { ...supervision, delivery: "none", reason: `${reason} The browser action was not run.` } }
        : { ...shown, screen: "live", supervision: { ...supervision, screen: "live", requestedScreen: "agent", delivery: "direct", reason: `${reason} It ran where the window is.` } };
    },

    release: releaseDriver,
  };
}
