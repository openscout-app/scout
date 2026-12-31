/**
 * Browser adapter interface and single-lease router for Scout browser use.
 * Enforces one driver at a time, origin allow-lists, secret-cutoff protection,
 * and adapter selection (Scout companion -> Scout Desktop -> Scout native -> browser-use -> browserbase).
 */
import { randomUUID } from "node:crypto";
import {
  DEFAULT_BROWSER_ADAPTER_ORDER,
  isOriginAllowed,
  isSecretCutoffOrigin,
  pickBrowserAdapter,
  validateBrowserTabId,
  validateBrowserUrl,
  type BrowserActionRequest,
  type BrowserAdapterHealth,
  type BrowserAdapterId,
  type BrowserLease,
  type BrowserProfileScope,
  type BrowserReceipt,
  type BrowserScreenSpace,
  type BrowserSurfaceMode,
} from "@openscout/protocol";
import { isAgentScreenRequired, type BrowserSupervisionController } from "./supervision.js";
import { isDedicatedScoutDirectoryName, validateChromeProfileDirectory } from "./scout-native.js";

export interface BrowserAdapter {
  readonly id: BrowserAdapterId;
  readonly platform?: NodeJS.Platform;
  health(): Promise<BrowserAdapterHealth>;
  resolveProfileDirectory?(profile: string): Promise<string | null>;
  execute(request: BrowserActionRequest, lease?: BrowserLease): Promise<BrowserReceipt>;
}

const DEFAULT_LEASE_TTL_MS = 5 * 60_000;

const SUPPORTED_MODES_BY_ADAPTER: Record<BrowserAdapterId, readonly BrowserSurfaceMode[]> = {
  "scout-companion": ["companion", "regular"],
  "scout-desktop": ["managed"],
  "scout-native": ["managed", "regular"],
  "scout-safari": ["managed", "regular"],
  "browser-use": ["managed"],
  browserbase: ["remote"],
};

function isAdapterCompatibleWithMode(adapterId: BrowserAdapterId, mode: BrowserSurfaceMode): boolean {
  return SUPPORTED_MODES_BY_ADAPTER[adapterId].includes(mode);
}

function normalizeProfileDirectoryKey(
  value: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return platform === "darwin" || platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** True when a request names a browser that only runs on the operator's screen, or that Scout does not place. */
function namesAnotherSurface(request: BrowserActionRequest): boolean {
  return (request.mode !== undefined && request.mode !== "managed")
    || (request.adapter !== undefined && request.adapter !== "scout-native")
    || request.profileScope === "scout-scoped"
    || request.profileScope === "personal"
    || Boolean(request.profile && isDedicatedScoutDirectoryName(request.profile));
}

export class BrowserRouter {
  private readonly adapters: Map<BrowserAdapterId, BrowserAdapter>;
  private readonly order: readonly BrowserAdapterId[];
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly supervision?: BrowserSupervisionController;
  private readonly defaultToScoutProfile: boolean;
  private lease: BrowserLease | null = null;
  /** The screen each driver chose by name, per profile. Only an open names it, so later actions follow it. */
  private readonly chosenScreens = new Map<string, Map<string, BrowserScreenSpace>>();

  constructor(
    adapters: readonly BrowserAdapter[],
    options: {
      order?: readonly BrowserAdapterId[];
      now?: () => number;
      platform?: NodeJS.Platform;
      supervision?: BrowserSupervisionController;
      defaultToScoutProfile?: boolean;
    } = {},
  ) {
    this.adapters = new Map(adapters.map((adapter) => [adapter.id, adapter]));
    this.order = options.order ?? DEFAULT_BROWSER_ADAPTER_ORDER;
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? process.platform;
    this.supervision = options.supervision;
    this.defaultToScoutProfile = options.defaultToScoutProfile ?? false;
  }

  /** Health reading for every registered adapter, in preference order. */
  async health(): Promise<BrowserAdapterHealth[]> {
    const ordered = this.order
      .map((id) => this.adapters.get(id))
      .filter((adapter): adapter is BrowserAdapter => Boolean(adapter));
    for (const adapter of this.adapters.values()) {
      if (!ordered.includes(adapter)) ordered.push(adapter);
    }
    return Promise.all(ordered.map((adapter) => adapter.health()));
  }

  /**
   * True when the Scout Browser Companion extension is connected in the kind of
   * normal Chrome profile this request is for: the Scout profile by default, or a
   * personal profile it was set up in (the personal grant is still checked).
   */
  private async companionDrivesRegularProfile(request: BrowserActionRequest): Promise<boolean> {
    // The extension attests a role. Only native Chrome can target an exact Scout directory.
    if (request.profile && (request.profileScope === "scout-scoped" || isDedicatedScoutDirectoryName(request.profile))) {
      return false;
    }
    const companion = this.adapters.get("scout-companion");
    if (!companion) return false;
    const reading = await companion.health();
    if (!reading.available) return false;
    const wantsScout = request.profileScope === "scout-scoped"
      || (request.profileScope !== "personal"
        && (request.profile === undefined || isDedicatedScoutDirectoryName(request.profile)));
    const scope = wantsScout ? "scout-scoped" : "personal";
    return Boolean(reading.profiles?.some((p) => p.mode === "regular" && p.profileScope === scope));
  }

  /** Active lease if still valid, else null. */
  currentLease(): BrowserLease | null {
    if (this.lease && this.lease.expiresAt <= this.now()) {
      this.lease = null;
    }
    return this.lease;
  }

  /** Acquire the single-driver lease for an adapter, or fail if another driver holds it. */
  async acquireLease(options: {
    driverId: string;
    prefer?: BrowserAdapterId | null;
    mode?: BrowserSurfaceMode;
    profile?: string;
    profileDirectory?: string;
    profileScope?: BrowserProfileScope;
    allowPersonalProfile?: boolean;
    ttlMs?: number;
  }): Promise<{ ok: true; lease: BrowserLease } | { ok: false; error: string }> {
    const active = this.currentLease();
    if (active && active.driverId !== options.driverId) {
      return {
        ok: false,
        error: `Browser lease is currently held by ${active.driverId} (${active.adapter}).`,
      };
    }

    if (options.prefer && options.mode && !isAdapterCompatibleWithMode(options.prefer, options.mode)) {
      return {
        ok: false,
        error: `Adapter '${options.prefer}' does not support mode '${options.mode}'.`,
      };
    }

    const readings = await this.health();
    let picked: BrowserAdapterHealth | null = null;
    if (!options.prefer && options.mode === "regular" && this.adapters.has("scout-native")) {
      picked = { id: "scout-native", available: true, mode: "regular" };
    } else if (!options.prefer && options.mode === "companion" && this.adapters.has("scout-companion")) {
      const comp = readings.find((r) => r.id === "scout-companion");
      picked = comp?.available ? comp : null;
    } else {
      picked = pickBrowserAdapter(readings, options.prefer ?? null, this.order);
      if (!picked && options.mode === "regular" && this.adapters.has("scout-native")) {
        picked = { id: "scout-native", available: true, mode: "regular" };
      }
    }
    if (!picked) {
      return {
        ok: false,
        error: "No browser adapter is currently available. Start the Scout Chrome Companion, Scout Desktop, or enable chrome://inspect/#remote-debugging.",
      };
    }

    const nextAdapter = picked.id;
    const nextMode = options.mode ?? picked.mode;
    if (!isAdapterCompatibleWithMode(nextAdapter, nextMode)) {
      return {
        ok: false,
        error: `Adapter '${nextAdapter}' does not support mode '${nextMode}'.`,
      };
    }

    const isSameDriver = active?.driverId === options.driverId;
    const nextProfile = options.profile !== undefined
      ? options.profile.trim() || undefined
      : isSameDriver
        ? active.profile
        : undefined;
    let nextProfileDirectory = options.profileDirectory !== undefined
      ? options.profileDirectory.trim() || undefined
      : options.profile !== undefined
        ? undefined
        : isSameDriver
          ? active.profileDirectory
          : undefined;
    const nextScope = options.profileScope ?? (isSameDriver ? active.profileScope : undefined);

    if (nextProfileDirectory) {
      try {
        nextProfileDirectory = validateChromeProfileDirectory(nextProfileDirectory);
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const chosenAdapter = this.adapters.get(nextAdapter);
    const requiresPersonalLease = nextScope === "personal" || options.allowPersonalProfile === true;
    if (requiresPersonalLease && !nextProfileDirectory && nextProfile) {
      if (chosenAdapter?.resolveProfileDirectory) {
        const resolvedDir = await chosenAdapter.resolveProfileDirectory(nextProfile);
        if (!resolvedDir) {
          return {
            ok: false,
            error: `Could not resolve personal Chrome profile '${nextProfile}' to a unique canonical profile directory.`,
          };
        }
        nextProfileDirectory = resolvedDir;
      } else {
        try {
          nextProfileDirectory = validateChromeProfileDirectory(nextProfile);
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }

    const effectivePlatform = chosenAdapter?.platform ?? this.platform;
    const samePermissionTuple = Boolean(
      isSameDriver
      && active.personalProfilePermitted === true
      && active.adapter === nextAdapter
      && active.mode === nextMode
      && active.profileScope === nextScope
      && normalizeProfileDirectoryKey(active.profileDirectory, effectivePlatform) !== null
      && normalizeProfileDirectoryKey(active.profileDirectory, effectivePlatform)
        === normalizeProfileDirectoryKey(nextProfileDirectory, effectivePlatform),
    );

    let personalProfilePermitted: boolean | undefined;
    if (requiresPersonalLease) {
      if (!nextProfileDirectory) {
        return {
          ok: false,
          error: "Personal Chrome profile leases must bind to a specific canonical profile directory (wildcard personal leases are not permitted).",
        };
      }
      if (options.allowPersonalProfile === true) {
        personalProfilePermitted = true;
      } else if (options.allowPersonalProfile === false) {
        return {
          ok: false,
          error: "Acquiring a personal Chrome profile lease requires explicit permission (allowPersonalProfile: true).",
        };
      } else if (samePermissionTuple) {
        personalProfilePermitted = true;
      } else {
        return {
          ok: false,
          error: "Acquiring or changing a personal Chrome profile lease requires explicit permission (allowPersonalProfile: true) for that exact profile, mode, and adapter.",
        };
      }
    }

    const at = this.now();
    const lease: BrowserLease = {
      leaseId: isSameDriver ? active.leaseId : `blease_${randomUUID().slice(0, 12)}`,
      driverId: options.driverId,
      adapter: nextAdapter,
      mode: nextMode,
      ...(nextProfile ? { profile: nextProfile } : {}),
      ...(nextProfileDirectory ? { profileDirectory: nextProfileDirectory } : {}),
      ...(nextScope ? { profileScope: nextScope } : {}),
      ...(personalProfilePermitted ? { personalProfilePermitted } : {}),
      acquiredAt: isSameDriver ? active.acquiredAt : at,
      expiresAt: at + (options.ttlMs ?? DEFAULT_LEASE_TTL_MS),
    };
    this.lease = lease;
    return { ok: true, lease };
  }

  releaseLease(driverId: string, leaseId?: string): boolean {
    const active = this.currentLease();
    if (!active) return false;
    if (active.driverId !== driverId) return false;
    if (leaseId && active.leaseId !== leaseId) return false;
    this.lease = null;
    this.chosenScreens.delete(driverId);
    void this.supervision?.release(driverId, "done");
    return true;
  }

  /**
   * Remembers a screen the driver names, and applies it to its later actions on
   * the same browser. Without this a click after `open` on the agent screen, or
   * after a chosen direct `open`, would fall back to the default.
   */
  private followChosenScreen(request: BrowserActionRequest): BrowserActionRequest {
    const profile = request.profile?.trim() || "";
    const chosen = this.chosenScreens.get(request.driverId);
    if (request.screen) {
      if (chosen) chosen.set(profile, request.screen);
      else this.chosenScreens.set(request.driverId, new Map([[profile, request.screen]]));
      return request;
    }
    if (namesAnotherSurface(request)) {
      // Opening another browser on purpose is a new choice.
      if (request.action === "open") chosen?.delete(profile);
      return request;
    }
    if (!chosen) return request;
    // An action with no profile goes to whichever browser is running, so any agent-screen choice covers it.
    const screen = chosen.get(profile) ?? (profile ? chosen.get("") : [...chosen.values()].sort()[0]);
    return screen ? { ...request, screen } : request;
  }

  /** Execute a browser action through the selected adapter with origin, secret-cutoff, and lease checks. */
  async execute(request: BrowserActionRequest): Promise<BrowserReceipt> {
    const at = this.now();

    if (request.tabId !== undefined) {
      const validatedTabId = validateBrowserTabId(request.tabId);
      if (!validatedTabId.ok) {
        return {
          ok: false,
          action: request.action,
          adapter: request.adapter ?? this.order[0] ?? "scout-companion",
          mode: request.mode ?? "companion",
          url: request.url,
          controlAvailable: false,
          error: validatedTabId.error,
          data: { code: "invalid_tab_id" },
          at,
        };
      }
    }

    if (request.url) {
      const validatedUrl = validateBrowserUrl(request.url);
      if (!validatedUrl.ok) {
        return {
          ok: false,
          action: request.action,
          adapter: request.adapter ?? this.order[0] ?? "scout-companion",
          mode: request.mode ?? "companion",
          url: request.url,
          controlAvailable: false,
          error: validatedUrl.error,
          data: { code: "invalid_browser_url" },
          at,
        };
      }
      if (!isOriginAllowed(validatedUrl.url, request.policy)) {
        return {
          ok: false,
          action: request.action,
          adapter: request.adapter ?? this.order[0] ?? "scout-companion",
          mode: request.mode ?? "companion",
          url: request.url,
          controlAvailable: false,
          error: `Origin not permitted by policy: ${request.url}`,
          at,
        };
      }
      if (
        (request.action === "snapshot" || request.action === "screenshot") &&
        isSecretCutoffOrigin(validatedUrl.url, request.policy)
      ) {
        return {
          ok: false,
          action: request.action,
          adapter: request.adapter ?? this.order[0] ?? "scout-companion",
          mode: request.mode ?? "companion",
          url: request.url,
          controlAvailable: false,
          error: `Observation blocked by secret cutoff for ${request.url}`,
          at,
        };
      }
    }

    const active = this.currentLease();
    if (active && active.driverId !== request.driverId) {
      return {
        ok: false,
        action: request.action,
        adapter: active.adapter,
        mode: active.mode,
        leaseId: active.leaseId,
        controlAvailable: false,
        error: `Browser lease is held by ${active.driverId}.`,
        at,
      };
    }

    if (active && active.driverId === request.driverId && active.mode === "regular" && request.mode === "managed") {
      return {
        ok: false,
        action: request.action,
        adapter: request.adapter ?? active.adapter,
        mode: "regular",
        leaseId: active.leaseId,
        url: request.url,
        controlAvailable: false,
        error: "Cannot override an active 'regular' browser lease with mode 'managed'; release the regular lease first.",
        data: { code: "lease_mode_downgrade_refused" },
        at,
      };
    }

    if (request.adapter && request.mode && !isAdapterCompatibleWithMode(request.adapter, request.mode)) {
      return {
        ok: false,
        action: request.action,
        adapter: request.adapter,
        mode: request.mode,
        leaseId: active?.leaseId,
        url: request.url,
        controlAvailable: false,
        error: `Adapter '${request.adapter}' does not support mode '${request.mode}'.`,
        data: { code: "incompatible_adapter_mode" },
        at,
      };
    }

    const usesScreen = request.action !== "profiles" && request.action !== "companion_status";
    if (usesScreen) request = this.followChosenScreen(request);
    // Only managed Chrome can be put on the agent screen, so that choice also picks the browser.
    if (usesScreen && !active && !request.adapter && !namesAnotherSurface(request) && this.adapters.has("scout-native") && isAgentScreenRequired(request)) {
      request = { ...request, adapter: "scout-native" };
    }

    // Keep default actions on the same profile, including when a disconnected
    // Companion would otherwise cause a fallback to an unrelated tab store.
    if (this.defaultToScoutProfile && !active && !request.adapter && !request.mode
      && (!request.profile || isDedicatedScoutDirectoryName(request.profile))
      && (!request.profileScope || request.profileScope === "scout-scoped")) {
      request = { ...request, mode: "regular" };
    }

    let modePreferredAdapter: BrowserAdapterId | null = null;
    if (!request.adapter) {
      if (request.mode === "regular") {
        // Normal Chrome: the Scout Browser Companion extension drives the profile it is
        // set up in; without it, scout-native can still open pages there.
        modePreferredAdapter = (await this.companionDrivesRegularProfile(request)) ? "scout-companion" : "scout-native";
      } else if (request.mode === "companion") {
        modePreferredAdapter = "scout-companion";
      } else if (request.mode === "managed") {
        if (request.profile) {
          modePreferredAdapter = "scout-native";
        } else {
          const nativeAdapter = this.adapters.get("scout-native");
          const desktopAdapter = this.adapters.get("scout-desktop");
          const nativeAvailable = nativeAdapter ? (await nativeAdapter.health()).available : false;
          if (nativeAvailable) {
            modePreferredAdapter = "scout-native";
          } else if (desktopAdapter && (await desktopAdapter.health()).available) {
            modePreferredAdapter = "scout-desktop";
          } else {
            modePreferredAdapter = "scout-native";
          }
        }
      }
    }
    let chosenId: BrowserAdapterId | null = request.adapter ?? modePreferredAdapter ?? active?.adapter ?? null;
    if (!chosenId) {
      const readings = await this.health();
      chosenId = pickBrowserAdapter(readings, null, this.order)?.id ?? null;
      // Nothing ready: scout-native can still open pages in the Scout profile and say what is missing.
      if (!chosenId && this.adapters.has("scout-native")) chosenId = "scout-native";
    }
    const adapter = chosenId ? this.adapters.get(chosenId) : undefined;
    if (!adapter) {
      return {
        ok: false,
        action: request.action,
        adapter: request.adapter ?? "scout-companion",
        mode: request.mode ?? "companion",
        controlAvailable: false,
        error: "No available browser adapter could handle this request.",
        at,
      };
    }

    const effectiveMode: BrowserSurfaceMode | undefined =
      request.mode
      ?? (active && active.adapter === adapter.id ? active.mode : undefined)
      ?? (adapter.id === "scout-companion" ? "companion" : undefined);
    const effectiveProfileScope: BrowserProfileScope | undefined =
      request.profileScope
      ?? (active && active.adapter === adapter.id ? active.profileScope : undefined);

    if (effectiveMode && !isAdapterCompatibleWithMode(adapter.id, effectiveMode)) {
      return {
        ok: false,
        action: request.action,
        adapter: adapter.id,
        mode: effectiveMode,
        leaseId: active?.leaseId,
        url: request.url,
        controlAvailable: false,
        error: `Adapter '${adapter.id}' does not support mode '${effectiveMode}'.`,
        data: { code: "incompatible_adapter_mode" },
        at,
      };
    }

    const effectivePlatform = adapter.platform ?? this.platform;
    const reqProfileKey = normalizeProfileDirectoryKey(request.profile, effectivePlatform);
    const resolvedReqProfileDir =
      request.profile && adapter.resolveProfileDirectory
        ? await adapter.resolveProfileDirectory(request.profile)
        : request.profile;
    const resolvedReqDirKey = normalizeProfileDirectoryKey(resolvedReqProfileDir ?? undefined, effectivePlatform);
    const targetingPersonalProfile =
      effectiveProfileScope === "personal"
      || (effectiveMode === "regular"
        && request.profile !== undefined
        && reqProfileKey !== null
        && !isDedicatedScoutDirectoryName(resolvedReqProfileDir ?? request.profile));

    if (targetingPersonalProfile) {
      const leaseCanonicalDirKey = normalizeProfileDirectoryKey(active?.profileDirectory, effectivePlatform);
      const leaseMatchesTuple = Boolean(
        active?.personalProfilePermitted === true
        && active.driverId === request.driverId
        && active.profileScope === "personal"
        && active.adapter === adapter.id
        && active.mode === (effectiveMode ?? "regular")
        && leaseCanonicalDirKey !== null
        && resolvedReqDirKey !== null
        && leaseCanonicalDirKey === resolvedReqDirKey,
      );

      if (request.allowPersonalProfile !== true && !leaseMatchesTuple) {
        return {
          ok: false,
          action: request.action,
          adapter: adapter.id,
          mode: effectiveMode ?? "regular",
          leaseId: active?.leaseId,
          url: request.url,
          controlAvailable: false,
          error: "Personal Chrome profile access requires explicit permission (pass allowPersonalProfile: true or acquire a personal-profile lease bound to this exact profile, mode, and adapter). Use the default Scout-scoped profile ('Scout') for normal agent browsing.",
          data: { code: "personal_profile_permission_required" },
          at,
        };
      }
      if (!reqProfileKey) {
        return {
          ok: false,
          action: request.action,
          adapter: adapter.id,
          mode: effectiveMode ?? "regular",
          leaseId: active?.leaseId,
          url: request.url,
          controlAvailable: false,
          error: "Personal Chrome profile access must name a specific profile (wildcard personal profile access is not permitted).",
          data: { code: "personal_profile_permission_required" },
          at,
        };
      }
    }

    if (
      request.action === "close"
      && request.scope === "browser"
      && (effectiveMode === "regular"
        || effectiveMode === "companion"
        || active?.mode === "regular"
        || active?.mode === "companion"
        || effectiveProfileScope === "scout-scoped"
        || effectiveProfileScope === "personal"
        || active?.profileScope === "scout-scoped"
        || active?.profileScope === "personal"
        || adapter.id === "scout-companion")
    ) {
      return {
        ok: false,
        action: "close",
        adapter: adapter.id,
        mode: effectiveMode ?? (adapter.id === "scout-companion" ? "companion" : "regular"),
        leaseId: active?.leaseId,
        controlAvailable: false,
        error: "Refusing to close the user's regular browser; close individual tabs or quit the browser directly.",
        data: { code: "regular_browser_close_refused" },
        at,
      };
    }

    const normalizedRequest: BrowserActionRequest = {
      ...request,
      ...(effectiveMode && request.mode === undefined ? { mode: effectiveMode } : {}),
      ...(effectiveProfileScope && request.profileScope === undefined ? { profileScope: effectiveProfileScope } : {}),
    };

    const mode = effectiveMode ?? (adapter.id === "scout-native" ? "managed" : SUPPORTED_MODES_BY_ADAPTER[adapter.id][0]!);
    if (!this.supervision) {
      if (request.screen === "agent" && request.action !== "close") {
        const error = "This browser runs without Scout Computer, so there is no agent screen to use. The browser action was not run.";
        return {
          ok: false, action: request.action, adapter: adapter.id, mode, screen: "agent", leaseId: active?.leaseId, url: request.url, controlAvailable: false, error,
          supervision: { screen: "agent", delivery: "none", active: false, reason: error },
          data: { code: "agent_screen_unsupported", retryable: false }, at,
        };
      }
      return adapter.execute(normalizedRequest, active ?? undefined);
    }

    const prepared = await this.supervision.prepare(normalizedRequest, adapter.id);
    if (prepared.stop) {
      const { error, ...stop } = prepared.stop;
      return {
        ok: false,
        action: request.action,
        adapter: adapter.id,
        mode,
        screen: prepared.screen,
        leaseId: active?.leaseId,
        url: request.url,
        controlAvailable: false,
        supervision: prepared.supervision,
        error,
        data: stop,
        at,
      };
    }
    const enrichedRequest: BrowserActionRequest = {
      ...normalizedRequest,
      screen: prepared.screen,
      ...(prepared.background !== undefined && normalizedRequest.background === undefined ? { background: prepared.background } : {}),
      ...(prepared.windowBounds ? { windowBounds: prepared.windowBounds } : {}),
      ...(prepared.requireAgentScreen ? { requireAgentScreen: true } : {}),
    };
    const receipt = await adapter.execute(enrichedRequest, active ?? undefined);
    const recorded = await this.supervision.record(enrichedRequest, receipt, prepared);
    if (request.action === "close" && request.scope === "browser" && receipt.ok) {
      this.chosenScreens.get(request.driverId)?.delete(request.profile?.trim() || "");
    }
    return recorded;
  }
}
