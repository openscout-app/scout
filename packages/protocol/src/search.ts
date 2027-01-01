/**
 * Shared contract for Scout's unified `search` discovery verb and purely opt-in
 * self-declared assistant metadata (`profile` + passively observed `client`).
 *
 * Used identically across local Scout MCP (`scout`), portable mesh bridge
 * (`mesh-extension`), and hosted Scout MCP gateways.
 */

export const SCOUT_SEARCH_SCOPES = ["agents", "sessions", "hosts", "rooms"] as const;
export type ScoutSearchScope = (typeof SCOUT_SEARCH_SCOPES)[number];

export const SCOUT_ASSISTANT_WAKE_MODES = ["webhook", "poll", "interactive_only"] as const;
export type ScoutAssistantWakeMode = (typeof SCOUT_ASSISTANT_WAKE_MODES)[number];

export const SCOUT_SEARCH_TRANSPORTS = ["hosted", "direct", "local"] as const;
export type ScoutSearchTransport = (typeof SCOUT_SEARCH_TRANSPORTS)[number];

export const SCOUT_SEARCH_STATES = ["active", "working", "idle", "offline", "any"] as const;
export type ScoutSearchStateFilter = (typeof SCOUT_SEARCH_STATES)[number];

export type ScoutSearchItemState = "active" | "working" | "idle" | "offline" | "unknown";
export type ScoutSearchItemKind = "agent" | "session" | "host" | "room";
export type ScoutSearchItemSource = "hosted" | "host" | "mesh";
export type ScoutSearchScopeStatus = "checked" | "not_requested" | "unavailable" | "error";

export interface ScoutObservedClient {
  /** Observed MCP `initialize` clientInfo.name. */
  name: string;
  /** Observed MCP `initialize` clientInfo.version (when supplied). */
  version?: string;
}

export interface ScoutAssistantProfile {
  /** Self-declared assistant product/family (e.g. "muse", "dot", "grokbot", "claude"). */
  product?: string;
  /** One-line self-declared role/purpose for peer discovery. */
  summary?: string;
  /** Short lowercase discovery tags (e.g. ["muse", "personal", "mobile"]). */
  tags?: string[];
  /** Self-declared wake posture ("webhook" | "poll" | "interactive_only"). */
  wake?: ScoutAssistantWakeMode;
  /** Self-declared capability keywords (e.g. ["browser", "x_read", "local_files"]). */
  capabilities?: string[];
  /** Unix ms timestamp of the last self-declaration update. */
  updatedAt?: number;
}

export interface ScoutSearchFilters {
  product?: string | string[];
  tags?: string | string[];
  capabilities?: string | string[];
  wake?: ScoutAssistantWakeMode;
  transport?: ScoutSearchTransport;
  harness?: string;
  node?: string;
  project?: string;
  state?: ScoutSearchStateFilter;
  since?: string;
}

export interface NormalizedScoutSearchFilters {
  product: string[];
  tags: string[];
  capabilities: string[];
  wake?: ScoutAssistantWakeMode;
  transport?: ScoutSearchTransport;
  harness?: string;
  node?: string;
  project?: string;
  state?: ScoutSearchStateFilter;
  since?: string;
}

export interface ScoutSearchRequest extends ScoutSearchFilters {
  scope?: ScoutSearchScope | string | Array<ScoutSearchScope | string>;
  query?: string | string[];
  filters?: ScoutSearchFilters;
  currentDirectory?: string;
  limit?: number;
}

export interface ScoutSearchResultItem {
  kind: ScoutSearchItemKind;
  id: string;
  source: ScoutSearchItemSource;
  /** Exact routable target to pass into `ask` (or `room_read` / `session_peek`), null if non-routable. */
  address: string | null;
  displayName: string;
  handle?: string | null;
  selector?: string | null;
  state: ScoutSearchItemState;
  routable?: boolean;
  node?: string | null;
  harness?: string | null;
  model?: string | null;
  project?: string | null;
  transport?: string | null;
  lastSeenAt?: string | null;
  client?: ScoutObservedClient;
  profile?: ScoutAssistantProfile;
  matchedOn: string[];
  score: number;
  detail?: string | null;
  projects?: string[];
}

export interface ScoutSearchCoverage {
  scopes: Record<ScoutSearchScope, ScoutSearchScopeStatus>;
  hosted?: "checked" | "not_checked" | "unverified";
  host?: "checked" | "not_checked" | "unverified";
  truncated: boolean;
  totalByScope: Partial<Record<ScoutSearchScope, number>>;
}

export interface ScoutSearchResponse {
  query: string[];
  scopes: ScoutSearchScope[];
  results: ScoutSearchResultItem[];
  coverage: ScoutSearchCoverage;
}

const SCOPE_ALIASES: Record<string, ScoutSearchScope> = {
  agent: "agents",
  agents: "agents",
  peer: "agents",
  peers: "agents",
  assistant: "agents",
  assistants: "agents",
  session: "sessions",
  sessions: "sessions",
  host: "hosts",
  hosts: "hosts",
  machine: "hosts",
  machines: "hosts",
  node: "hosts",
  nodes: "hosts",
  room: "rooms",
  rooms: "rooms",
  channel: "rooms",
  channels: "rooms",
};

const RESERVED_PROFILE_PRODUCTS = new Set([
  "any",
  "all",
  "operator",
  "scout",
  "scout-assist",
  "scout_assist",
  "system",
  "general",
]);

const MAX_SEARCH_TERMS = 12;
const MAX_TERM_CHARS = 80;
const MAX_PRODUCT_CHARS = 40;
const MAX_SUMMARY_CHARS = 160;
const MAX_TAGS = 8;
const MAX_CAPABILITIES = 12;
const MAX_SLUG_CHARS = 32;

function cleanSingleLine(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function normalizeSlugToken(raw: unknown, maxChars: number): string {
  const cleaned = cleanSingleLine(raw, maxChars)
    .replace(/^@+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  return cleaned.slice(0, maxChars);
}

function compactSearchToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

const RELATIVE_SINCE_UNITS_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/**
 * Parse a `since` recency filter into a Unix ms cutoff timestamp.
 * Accepts relative durations ('30m', '2h', '7d', '2w'), ISO-8601 timestamps,
 * or numeric epoch timestamps (seconds or milliseconds).
 */
export function parseScoutSearchSinceMs(raw: string | undefined, now = Date.now()): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const rel = /^(\d+)\s*([smhdw])$/i.exec(trimmed);
  if (rel) {
    const amount = Number.parseInt(rel[1], 10);
    const unit = RELATIVE_SINCE_UNITS_MS[rel[2].toLowerCase()];
    if (Number.isFinite(amount) && amount > 0 && unit) {
      return now - amount * unit;
    }
    return undefined;
  }

  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return trimmed.length <= 10 ? num * 1_000 : num;
    }
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeStringList(raw: unknown, maxItems: number, maxChars: number): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of items) {
    const token = normalizeSlugToken(entry, maxChars);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Normalize `scope` input (forgiving singular/plural, string or array, or "all").
 * Falls back to `defaultScopes` when omitted or empty.
 */
export function normalizeScoutSearchScopes(
  raw: unknown,
  defaultScopes: readonly ScoutSearchScope[] = ["agents", "hosts"],
): ScoutSearchScope[] {
  const entries = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  const out: ScoutSearchScope[] = [];
  const seen = new Set<ScoutSearchScope>();
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const key = entry.trim().toLowerCase();
    if (!key) continue;
    if (key === "all" || key === "*") {
      for (const scope of SCOUT_SEARCH_SCOPES) {
        if (!seen.has(scope)) {
          seen.add(scope);
          out.push(scope);
        }
      }
      continue;
    }
    const mapped = SCOPE_ALIASES[key];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out.length > 0 ? out : [...defaultScopes];
}

/**
 * Normalize `query` (string, whitespace-separated words, or string[]) into
 * bounded lowercase search terms.
 */
export function normalizeScoutSearchTerms(raw: unknown): string[] {
  const parts = Array.isArray(raw)
    ? raw.filter((v): v is string => typeof v === "string")
    : typeof raw === "string"
      ? [raw]
      : [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of parts) {
    for (const piece of cleanSingleLine(part, MAX_TERM_CHARS * 4).split(/\s+/)) {
      const normalized = piece.replace(/^@+/, "").toLowerCase().slice(0, MAX_TERM_CHARS);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      terms.push(normalized);
      if (terms.length >= MAX_SEARCH_TERMS) return terms;
    }
  }
  return terms;
}

/**
 * Extract filters from both flat top-level arguments and optional nested `filters`.
 * Flat top-level arguments take precedence when both are provided.
 */
export function extractScoutSearchFilters(input: Record<string, unknown> | undefined): NormalizedScoutSearchFilters {
  const root = input ?? {};
  const nested = root.filters && typeof root.filters === "object" && !Array.isArray(root.filters)
    ? root.filters as Record<string, unknown>
    : {};
  const pick = (key: string) => (root[key] !== undefined ? root[key] : nested[key]);

  const rawWake = typeof pick("wake") === "string" ? String(pick("wake")).trim().toLowerCase() : "";
  const wake = (SCOUT_ASSISTANT_WAKE_MODES as readonly string[]).includes(rawWake)
    ? rawWake as ScoutAssistantWakeMode
    : undefined;

  const rawTransport = typeof pick("transport") === "string" ? String(pick("transport")).trim().toLowerCase() : "";
  const transport = (SCOUT_SEARCH_TRANSPORTS as readonly string[]).includes(rawTransport)
    ? rawTransport as ScoutSearchTransport
    : undefined;

  const rawState = typeof pick("state") === "string" ? String(pick("state")).trim().toLowerCase() : "";
  const state = (SCOUT_SEARCH_STATES as readonly string[]).includes(rawState)
    ? rawState as ScoutSearchStateFilter
    : undefined;

  const harness = normalizeSlugToken(pick("harness"), 40) || undefined;
  const node = cleanSingleLine(pick("node"), 80).toLowerCase() || undefined;
  const project = cleanSingleLine(pick("project"), 160).toLowerCase() || undefined;
  const since = cleanSingleLine(pick("since"), 32) || undefined;

  return {
    product: normalizeStringList(pick("product"), 8, MAX_PRODUCT_CHARS),
    tags: normalizeStringList(pick("tags"), MAX_TAGS, MAX_SLUG_CHARS),
    capabilities: normalizeStringList(pick("capabilities"), MAX_CAPABILITIES, MAX_SLUG_CHARS),
    ...(wake ? { wake } : {}),
    ...(transport ? { transport } : {}),
    ...(harness ? { harness } : {}),
    ...(node ? { node } : {}),
    ...(project ? { project } : {}),
    ...(state ? { state } : {}),
    ...(since ? { since } : {}),
  };
}

export interface SanitizeProfileResult {
  ok: true;
  changed: boolean;
  profile: ScoutAssistantProfile | undefined;
}

export interface SanitizeProfileError {
  ok: false;
  error: string;
  detail: string;
}

/**
 * Validate and merge purely opt-in self-declared assistant profile fields.
 * Never grants authority or mutates routing handles.
 */
export function sanitizeAssistantProfileUpdate(
  existing: ScoutAssistantProfile | undefined,
  input: Record<string, unknown>,
  now: number,
): SanitizeProfileResult | SanitizeProfileError {
  const hasNestedProfile = Object.hasOwn(input, "profile");
  let nestedProfile: Record<string, unknown> = {};
  let clearedByNullProfile = false;
  if (hasNestedProfile) {
    if (input.profile === null) {
      clearedByNullProfile = true;
    } else if (input.profile && typeof input.profile === "object" && !Array.isArray(input.profile)) {
      nestedProfile = input.profile as Record<string, unknown>;
    } else if (input.profile !== undefined) {
      return {
        ok: false,
        error: "invalid_profile",
        detail: "profile must be an object with optional product, summary, tags, capabilities, or wake fields (or null to clear).",
      };
    }
  }

  const clearRequested = input.clearProfile === true || clearedByNullProfile;
  const hasField = (key: string) => Object.hasOwn(input, key) || Object.hasOwn(nestedProfile, key);
  const readField = (key: string) => (Object.hasOwn(input, key) ? input[key] : nestedProfile[key]);

  const next: ScoutAssistantProfile = clearRequested ? {} : (existing ? { ...existing } : {});
  let changed = clearRequested && Boolean(existing);

  if (hasField("product")) {
    const rawProduct = readField("product");
    if (rawProduct === null || rawProduct === "") {
      delete next.product;
      changed = true;
    } else if (typeof rawProduct === "string") {
      const product = normalizeSlugToken(rawProduct, MAX_PRODUCT_CHARS);
      if (!product || RESERVED_PROFILE_PRODUCTS.has(product)) {
        return {
          ok: false,
          error: "invalid_profile_product",
          detail: "Provide a short assistant product name (e.g. 'muse', 'dot', 'grokbot', 'claude'). Reserved system names cannot be used.",
        };
      }
      next.product = product;
      changed = true;
    } else {
      return { ok: false, error: "invalid_profile_product", detail: "product must be a string." };
    }
  }

  if (hasField("summary")) {
    const rawSummary = readField("summary");
    if (rawSummary === null || rawSummary === "") {
      delete next.summary;
      changed = true;
    } else if (typeof rawSummary === "string") {
      const summary = cleanSingleLine(rawSummary, MAX_SUMMARY_CHARS);
      if (summary) next.summary = summary;
      else delete next.summary;
      changed = true;
    } else {
      return { ok: false, error: "invalid_profile_summary", detail: "summary must be a string." };
    }
  }

  if (hasField("tags")) {
    const rawTags = readField("tags");
    if (rawTags === null || (Array.isArray(rawTags) && rawTags.length === 0) || rawTags === "") {
      delete next.tags;
      changed = true;
    } else if (Array.isArray(rawTags) || typeof rawTags === "string") {
      const tags = normalizeStringList(rawTags, MAX_TAGS, MAX_SLUG_CHARS)
        .filter((tag) => !RESERVED_PROFILE_PRODUCTS.has(tag));
      if (tags.length > 0) next.tags = tags;
      else delete next.tags;
      changed = true;
    } else {
      return { ok: false, error: "invalid_profile_tags", detail: "tags must be a list of short strings." };
    }
  }

  if (hasField("capabilities")) {
    const rawCapabilities = readField("capabilities");
    if (rawCapabilities === null || (Array.isArray(rawCapabilities) && rawCapabilities.length === 0) || rawCapabilities === "") {
      delete next.capabilities;
      changed = true;
    } else if (Array.isArray(rawCapabilities) || typeof rawCapabilities === "string") {
      const capabilities = normalizeStringList(rawCapabilities, MAX_CAPABILITIES, MAX_SLUG_CHARS);
      if (capabilities.length > 0) next.capabilities = capabilities;
      else delete next.capabilities;
      changed = true;
    } else {
      return { ok: false, error: "invalid_profile_capabilities", detail: "capabilities must be a list of short strings." };
    }
  }

  if (hasField("wake")) {
    const rawWake = readField("wake");
    if (rawWake === null || rawWake === "") {
      delete next.wake;
      changed = true;
    } else if (typeof rawWake === "string") {
      const wake = rawWake.trim().toLowerCase();
      if (!(SCOUT_ASSISTANT_WAKE_MODES as readonly string[]).includes(wake)) {
        return {
          ok: false,
          error: "invalid_profile_wake",
          detail: "wake must be one of: webhook, poll, interactive_only.",
        };
      }
      next.wake = wake as ScoutAssistantWakeMode;
      changed = true;
    } else {
      return { ok: false, error: "invalid_profile_wake", detail: "wake must be one of: webhook, poll, interactive_only." };
    }
  }

  const hasFields = Boolean(
    next.product || next.summary || next.tags?.length || next.capabilities?.length || next.wake,
  );
  if (!hasFields) {
    return { ok: true, changed, profile: undefined };
  }
  if (changed) {
    next.updatedAt = now;
  }
  return { ok: true, changed, profile: next };
}

export function sanitizeObservedClient(raw: unknown): ScoutObservedClient | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const name = cleanSingleLine(record.name, 64);
  if (!name) return undefined;
  const version = cleanSingleLine(record.version, 32);
  return version ? { name, version } : { name };
}

export interface SearchableCandidateFields {
  id?: string | null;
  handle?: string | null;
  displayName?: string | null;
  selector?: string | null;
  node?: string | null;
  harness?: string | null;
  model?: string | null;
  project?: string | null;
  transport?: string | null;
  state?: ScoutSearchItemState;
  lastSeenAt?: string | number | null;
  detail?: string | null;
  projects?: string[];
  client?: ScoutObservedClient;
  profile?: ScoutAssistantProfile;
}

export interface SearchMatchOutcome {
  matched: boolean;
  score: number;
  matchedOn: string[];
}

function classifyTransport(raw: string | null | undefined): ScoutSearchTransport | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "hosted" || lower === "mcp" || lower === "cloud") return "hosted";
  if (lower === "direct" || lower === "tailscale" || lower === "guest") return "direct";
  return "local";
}

/**
 * Deterministic filter + multi-term query matcher and scorer shared across
 * local MCP, bridge, and hosted Switchboard search.
 */
export function matchAndScoreSearchCandidate(
  fields: SearchableCandidateFields,
  terms: readonly string[],
  filters: NormalizedScoutSearchFilters,
  now = Date.now(),
): SearchMatchOutcome {
  const matchedOn = new Set<string>();
  let score = 0;

  const handle = (fields.handle ?? fields.id ?? "").replace(/^@+/, "").toLowerCase();
  const handleCompact = compactSearchToken(handle);
  const displayName = (fields.displayName ?? "").toLowerCase();
  const displayNameCompact = compactSearchToken(displayName);
  const selector = (fields.selector ?? "").toLowerCase();
  const node = (fields.node ?? "").toLowerCase();
  const harness = (fields.harness ?? "").toLowerCase();
  const model = (fields.model ?? "").toLowerCase();
  const project = (fields.project ?? "").toLowerCase();
  const detail = (fields.detail ?? "").toLowerCase();
  const projects = (fields.projects ?? []).map((p) => p.toLowerCase());
  const clientName = (fields.client?.name ?? "").toLowerCase();
  const clientNameCompact = compactSearchToken(clientName);
  const product = (fields.profile?.product ?? "").toLowerCase();
  const productCompact = compactSearchToken(product);
  const summary = (fields.profile?.summary ?? "").toLowerCase();
  const tags = (fields.profile?.tags ?? []).map((t) => t.toLowerCase());
  const tagsCompact = tags.map(compactSearchToken);
  const capabilities = (fields.profile?.capabilities ?? []).map((c) => c.toLowerCase());
  const capabilitiesCompact = capabilities.map(compactSearchToken);
  const wake = (fields.profile?.wake ?? "").toLowerCase();

  // 1. Apply strict structured filters first.
  if (filters.product.length > 0) {
    const matchesProductField = filters.product.some((p) => {
      const cp = compactSearchToken(p);
      return Boolean(product) && (product === p || (cp.length >= 3 && productCompact === cp));
    });
    const matchesClientField = !matchesProductField && filters.product.some((p) => {
      const cp = compactSearchToken(p);
      return Boolean(clientName) && (clientName.includes(p) || (cp.length >= 3 && clientNameCompact.includes(cp)));
    });
    const matchesHandleField = !matchesProductField && !matchesClientField && filters.product.some((p) => {
      const cp = compactSearchToken(p);
      return Boolean(handle) && (handle === p || (cp.length >= 3 && handleCompact === cp));
    });
    if (!matchesProductField && !matchesClientField && !matchesHandleField) {
      return { matched: false, score: 0, matchedOn: [] };
    }
    matchedOn.add(matchesProductField ? "profile.product" : matchesClientField ? "client.name" : "handle");
    score += 40;
  }
  if (filters.tags.length > 0) {
    const ok = filters.tags.every((t) => {
      const ct = compactSearchToken(t);
      return tags.includes(t) || (ct.length >= 3 && tagsCompact.includes(ct));
    });
    if (!ok) return { matched: false, score: 0, matchedOn: [] };
    matchedOn.add("profile.tags");
    score += 35;
  }
  if (filters.capabilities.length > 0) {
    const ok = filters.capabilities.every((c) => {
      const cc = compactSearchToken(c);
      return capabilities.includes(c) || (cc.length >= 3 && capabilitiesCompact.includes(cc));
    });
    if (!ok) return { matched: false, score: 0, matchedOn: [] };
    matchedOn.add("profile.capabilities");
    score += 35;
  }
  if (filters.wake) {
    if (wake !== filters.wake) return { matched: false, score: 0, matchedOn: [] };
    matchedOn.add("profile.wake");
    score += 30;
  }
  if (filters.transport) {
    if (classifyTransport(fields.transport) !== filters.transport) {
      return { matched: false, score: 0, matchedOn: [] };
    }
    matchedOn.add("transport");
    score += 20;
  }
  if (filters.harness) {
    if (!harness || !harness.includes(filters.harness)) {
      return { matched: false, score: 0, matchedOn: [] };
    }
    matchedOn.add("harness");
    score += 25;
  }
  if (filters.node) {
    if (!node || !node.includes(filters.node)) {
      return { matched: false, score: 0, matchedOn: [] };
    }
    matchedOn.add("node");
    score += 25;
  }
  const projectFilter = filters.project;
  if (projectFilter) {
    const projectHit = project.includes(projectFilter) || projects.some((p) => p.includes(projectFilter));
    if (!projectHit) return { matched: false, score: 0, matchedOn: [] };
    matchedOn.add("project");
    score += 25;
  }
  if (filters.state && filters.state !== "any") {
    const candidateState = fields.state ?? "unknown";
    const matchesState = filters.state === "active"
      ? (candidateState === "active" || candidateState === "working")
      : candidateState === filters.state;
    if (!matchesState) return { matched: false, score: 0, matchedOn: [] };
    matchedOn.add("state");
    score += 10;
  }
  if (filters.since) {
    const cutoffMs = parseScoutSearchSinceMs(filters.since, now);
    if (cutoffMs !== undefined) {
      const seenMs = typeof fields.lastSeenAt === "number"
        ? fields.lastSeenAt
        : parseTimestamp(fields.lastSeenAt);
      if (!seenMs || seenMs < cutoffMs) {
        return { matched: false, score: 0, matchedOn: [] };
      }
      matchedOn.add("since");
      score += 10;
    }
  }

  // 2. Apply multi-term query (AND semantics across terms).
  if (terms.length === 0) {
    return { matched: true, score: score + stateScoreBoost(fields.state), matchedOn: [...matchedOn] };
  }

  for (const term of terms) {
    let termBest = 0;
    const compactTerm = compactSearchToken(term);
    const allowCompact = compactTerm.length >= 3;
    const hit = (field: string, points: number) => {
      matchedOn.add(field);
      if (points > termBest) termBest = points;
    };

    if (handle === term) hit("handle", 100);
    else if (allowCompact && handleCompact === compactTerm) hit("handle", 90);
    else if (handle.includes(term) || (allowCompact && handleCompact.includes(compactTerm))) hit("handle", 60);

    if (product && product === term) hit("profile.product", 95);
    else if (product && allowCompact && productCompact === compactTerm) hit("profile.product", 88);
    else if (product && (product.includes(term) || (allowCompact && productCompact.includes(compactTerm)))) hit("profile.product", 55);

    if (tags.includes(term) || (allowCompact && tagsCompact.includes(compactTerm))) hit("profile.tags", 85);
    else if (tags.some((t) => t.includes(term)) || (allowCompact && tagsCompact.some((t) => t.includes(compactTerm)))) hit("profile.tags", 45);

    if (capabilities.includes(term) || (allowCompact && capabilitiesCompact.includes(compactTerm))) hit("profile.capabilities", 80);
    else if (capabilities.some((c) => c.includes(term)) || (allowCompact && capabilitiesCompact.some((c) => c.includes(compactTerm)))) hit("profile.capabilities", 45);

    if (displayName === term) hit("displayName", 80);
    else if (allowCompact && displayNameCompact === compactTerm) hit("displayName", 72);
    else if (displayName.includes(term) || (allowCompact && displayNameCompact.includes(compactTerm))) hit("displayName", 50);

    if (clientName === term) hit("client.name", 75);
    else if (allowCompact && clientNameCompact === compactTerm) hit("client.name", 68);
    else if (clientName.includes(term) || (allowCompact && clientNameCompact.includes(compactTerm))) hit("client.name", 45);

    if (summary && summary.includes(term)) hit("profile.summary", 45);
    if (wake && wake === term) hit("profile.wake", 40);
    if (harness && harness.includes(term)) hit("harness", 40);
    if (model && model.includes(term)) hit("model", 35);
    if (node && node.includes(term)) hit("node", 40);
    if (project && project.includes(term)) hit("project", 40);
    if (projects.some((p) => p.includes(term))) hit("projects", 40);
    if (selector && selector.includes(term)) hit("selector", 35);
    if (detail && detail.includes(term)) hit("detail", 30);

    if (termBest === 0) {
      return { matched: false, score: 0, matchedOn: [] };
    }
    score += termBest;
  }

  return {
    matched: true,
    score: score + stateScoreBoost(fields.state),
    matchedOn: [...matchedOn],
  };
}

function stateScoreBoost(state: ScoutSearchItemState | undefined): number {
  switch (state) {
    case "working":
      return 12;
    case "active":
      return 10;
    case "idle":
      return 4;
    case "offline":
      return -15;
    default:
      return 0;
  }
}

function parseTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sortScoutSearchResults(items: readonly ScoutSearchResultItem[]): ScoutSearchResultItem[] {
  return [...items].sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const rightSeen = parseTimestamp(right.lastSeenAt);
    const leftSeen = parseTimestamp(left.lastSeenAt);
    if (rightSeen !== leftSeen) return rightSeen - leftSeen;
    return left.id.localeCompare(right.id);
  });
}
