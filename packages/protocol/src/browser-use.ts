/**
 * Scout browser-use protocol contracts: adapters, surface modes, leases,
 * origin allow-lists, and structured receipts.
 *
 * One interface for Scout's own browser stack (Chrome Companion extension,
 * Scout Desktop's browser tabs, managed Chrome profiles over CDP) and
 * pluggable external engines
 * (browser-use, browserbase).
 */

export const BROWSER_ADAPTER_IDS = [
  "scout-companion",
  "scout-desktop",
  "scout-native",
  "scout-safari",
  "browser-use",
  "browserbase",
] as const;

export type BrowserAdapterId = (typeof BROWSER_ADAPTER_IDS)[number];

/**
 * Default preference order: Scout's own companion, Scout Desktop's tabs,
 * managed Chrome, Safari, then external engines.
 */
export const DEFAULT_BROWSER_ADAPTER_ORDER: readonly BrowserAdapterId[] = [
  "scout-companion",
  "scout-desktop",
  "scout-native",
  "scout-safari",
  "browser-use",
  "browserbase",
];

export type BrowserSurfaceMode = "companion" | "managed" | "regular" | "remote";

/**
 * Trust/ownership boundary of a Chrome profile:
 * - "scout-scoped": dedicated Scout profile inside normal Chrome (--profile-directory=Scout). Default for normal Chrome.
 * - "personal": user's real personal profile inside normal Chrome (--profile-directory=Default|Profile N). Requires explicit permission or lease.
 * - "managed": isolated CDP profile directory under Scout/ChromeProfiles or Action/ChromeProfiles (only on an optional separate Chromium-family browser, never personal Google Chrome).
 */
export type BrowserProfileScope = "scout-scoped" | "personal" | "managed";

/**
 * Where browser automation runs:
 * - "agent" (default for managed Chrome): Scout Computer's virtual agent screen
 *   with a live PiP preview and floating supervision HUD so the operator's
 *   monitors, focus, and pointer stay untouched.
 * - "live": the operator's live desktop space (explicit exception or companion).
 */
export type BrowserScreenSpace = "agent" | "live";

export type BrowserWindowBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * How a browser action was delivered:
 * - "agent_screen": the browser window was checked to be on the agent screen first.
 * - "direct": sent straight to the browser, on the operator's screen.
 * - "none": not sent. The agent screen was refused, or was required and could not be used.
 */
export type BrowserDelivery = "agent_screen" | "direct" | "none";

export type BrowserSupervisionReceipt = {
  /** Where the action ran, or was going to run when `delivery` is "none". */
  screen: BrowserScreenSpace;
  /** What was asked for, when the action did not run there. */
  requestedScreen?: BrowserScreenSpace;
  /** Left out when it is not known, or when the action needs no screen. */
  delivery?: BrowserDelivery;
  active: boolean;
  leaseId?: string;
  screenId?: string;
  pip?: boolean;
  consent?: string;
  note?: string;
  windowBounds?: BrowserWindowBounds;
  reason?: string;
};

export type BrowserActionKind =
  | "open"
  | "snapshot"
  | "click"
  | "fill"
  | "resize"
  | "screenshot"
  | "tabs"
  | "close"
  | "profiles"
  | "import_cookies"
  | "companion_status"
  | "goal";

export type BrowserViewport = {
  width: number;
  height: number;
  mobile?: boolean;
  deviceScaleFactor?: number;
};

export type BrowserProfileInfo = {
  name: string;
  source: "scout" | "action" | "chrome";
  /** Surface mode this profile runs in: managed (CDP) or regular (installed Chrome). */
  mode?: "managed" | "regular";
  /** Trust/ownership scope of this profile: scout-scoped (normal Chrome default), personal (explicit permission), or managed (isolated CDP). */
  profileScope?: BrowserProfileScope;
  /** Chrome profile directory name (e.g. "Scout", "Default", "Profile 1") for regular Chrome profiles. */
  directory?: string;
  /** True when this managed profile currently has a live CDP port (or is regular Chrome's last_used profile). */
  active?: boolean;
  /** Live CDP port when this profile currently exposes an active DevTools endpoint. */
  cdpPort?: number;
};

export type BrowserAdapterHealth = {
  id: BrowserAdapterId;
  available: boolean;
  mode: BrowserSurfaceMode;
  reason?: string;
  bridgeUrl?: string;
  profiles?: BrowserProfileInfo[];
};

export type BrowserOriginPolicy = {
  /** Exact origins (scheme + host + optional port) permitted for this run. Empty/omitted means unrestricted local dev. */
  allowOrigins?: readonly string[];
  /** Origins where observation/capture must stop before any secret-revealing action. */
  secretCutoffOrigins?: readonly string[];
};

export type BrowserLease = {
  leaseId: string;
  driverId: string;
  adapter: BrowserAdapterId;
  mode: BrowserSurfaceMode;
  screen?: BrowserScreenSpace;
  profile?: string;
  /** Canonical profile directory bound to this lease when applicable. */
  profileDirectory?: string;
  profileScope?: BrowserProfileScope;
  /** True when the operator explicitly permitted this lease to target a real personal Chrome profile. */
  personalProfilePermitted?: boolean;
  acquiredAt: number;
  expiresAt: number;
};

export type BrowserActionRequest = {
  action: BrowserActionKind;
  driverId: string;
  leaseId?: string;
  adapter?: BrowserAdapterId;
  mode?: BrowserSurfaceMode;
  /** Where the browser runs: "agent" (virtual agent screen, default for managed Chrome) or "live" (user space). */
  screen?: BrowserScreenSpace;
  /** Show live PiP preview of the virtual agent screen when screen is "agent" (default true). */
  pip?: boolean;
  profile?: string;
  /** Profile scope inside normal Chrome ("scout-scoped" default vs "personal" real user) or "managed". */
  profileScope?: BrowserProfileScope;
  /** Explicit permission to target a real personal Chrome profile (Mode 2). */
  allowPersonalProfile?: boolean;
  url?: string;
  tabId?: string;
  selector?: string;
  label?: string;
  text?: string;
  goal?: string;
  outputPath?: string;
  reset?: boolean;
  viewport?: BrowserViewport;
  newTab?: boolean;
  background?: boolean;
  /** Internal target window bounds resolved from Scout Computer's virtual agent screen. */
  windowBounds?: BrowserWindowBounds;
  /** Internal: the action must not run unless the window is on the agent screen (`windowBounds`). */
  requireAgentScreen?: boolean;
  scope?: "tab" | "browser";
  policy?: BrowserOriginPolicy;
};

export type BrowserReceipt = {
  ok: boolean;
  action: BrowserActionKind;
  adapter: BrowserAdapterId;
  mode: BrowserSurfaceMode;
  /** Where the action actually ran, not what was asked for. */
  screen?: BrowserScreenSpace;
  leaseId?: string;
  url?: string;
  title?: string;
  viewport?: BrowserViewport;
  controlAvailable: boolean;
  artifactPath?: string;
  snapshot?: unknown;
  supervision?: BrowserSupervisionReceipt;
  /** Internal: what an adapter given `windowBounds` found when it checked where the window is. */
  windowPlacement?: "agent_screen" | "elsewhere";
  data?: unknown;
  error?: string;
  at: number;
};

const ALLOWED_BROWSER_URL_SCHEMES = new Set(["http:", "https:", "about:", "file:"]);

/**
 * Validates a browser navigation URL before dispatching to a browser binary or adapter.
 * Rejects switch-shaped inputs (leading '-'), control characters, and disallowed schemes.
 */
export function validateBrowserUrl(input: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: "Browser URL must not be empty." };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: `Invalid browser URL '${trimmed}': URLs must not start with '-'.` };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "Invalid browser URL: control characters are not permitted." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Invalid browser URL '${trimmed}'.` };
  }
  if (!ALLOWED_BROWSER_URL_SCHEMES.has(parsed.protocol.toLowerCase())) {
    return {
      ok: false,
      error: `Disallowed browser URL scheme '${parsed.protocol}' (allowed: http:, https:, about:, file:).`,
    };
  }
  return { ok: true, url: trimmed };
}

/** Validates an explicit browser tabId selector (rejects empty/whitespace and control chars). */
export function validateBrowserTabId(input: string): { ok: true; tabId: string } | { ok: false; error: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: "Invalid tabId: must be a non-empty string." };
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "Invalid tabId: control characters are not permitted." };
  }
  return { ok: true, tabId: trimmed };
}

/** Normalize a URL or origin string to its canonical origin (scheme + host + port), or null if invalid. */
export function normalizeOrigin(input: string): string | null {
  try {
    const parsed = new URL(input);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/** True when `url` is allowed by `policy.allowOrigins` (exact origin match; unrestricted if allowOrigins is empty). */
export function isOriginAllowed(url: string, policy?: BrowserOriginPolicy): boolean {
  const allow = policy?.allowOrigins;
  if (!allow || allow.length === 0) return true;
  const targetOrigin = normalizeOrigin(url);
  if (!targetOrigin) return false;
  return allow.some((entry) => normalizeOrigin(entry) === targetOrigin);
}

/** True when `url` matches a secret-cutoff origin where automated capture must stop. */
export function isSecretCutoffOrigin(url: string, policy?: BrowserOriginPolicy): boolean {
  const cutoffs = policy?.secretCutoffOrigins;
  if (!cutoffs || cutoffs.length === 0) return false;
  const targetOrigin = normalizeOrigin(url);
  if (!targetOrigin) return false;
  return cutoffs.some((entry) => normalizeOrigin(entry) === targetOrigin);
}

/** Pick the best available browser adapter from health readings, honoring an explicit preference first. */
export function pickBrowserAdapter(
  health: readonly BrowserAdapterHealth[],
  prefer?: BrowserAdapterId | null,
  order: readonly BrowserAdapterId[] = DEFAULT_BROWSER_ADAPTER_ORDER,
): BrowserAdapterHealth | null {
  const byId = new Map(health.map((item) => [item.id, item]));
  if (prefer) {
    const chosen = byId.get(prefer);
    if (chosen?.available) return chosen;
  }
  for (const id of order) {
    const candidate = byId.get(id);
    if (candidate?.available) return candidate;
  }
  return null;
}
