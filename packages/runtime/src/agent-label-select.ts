/**
 * Label selectors for `agents.call`.
 *
 * A selector is a space-separated list of terms, all of which must hold (AND):
 *
 * - `key:a,b`   the agent has label `key` with value `a` or `b` (OR within a key)
 * - `key`       the agent has label `key` with any value, or as a bare tag
 * - `!term`     the term does not hold (NOT)
 * - `*`         every agent
 *
 * Keys and values compare case-insensitively. A value may itself contain `:`
 * (`branch:feat/x:y` is key `branch`, value `feat/x:y`).
 *
 * Pure: no runtime state. The runtime derives each agent's label set with
 * `deriveAgentLabels` and matches it with `matchesSelector`.
 */

export type LabelSelectorTerm =
  | { readonly kind: "all"; readonly negate: false }
  | { readonly kind: "present"; readonly key: string; readonly negate: boolean }
  | { readonly kind: "values"; readonly key: string; readonly values: readonly string[]; readonly negate: boolean };

export interface LabelSelector {
  readonly source: string;
  readonly terms: readonly LabelSelectorTerm[];
}

/** Agent labels: key -> set of values. A bare tag is a key with no values. */
export type AgentLabelSet = ReadonlyMap<string, ReadonlySet<string>>;

export class LabelSelectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LabelSelectorError";
  }
}

const KEY_PATTERN = /^[a-z0-9][a-z0-9._/-]*$/;

function normalizeKey(raw: string, token: string): string {
  const key = raw.trim().toLowerCase();
  if (!key) throw new LabelSelectorError(`Selector term "${token}" has an empty key.`);
  if (!KEY_PATTERN.test(key)) {
    throw new LabelSelectorError(`Selector term "${token}" has an invalid key "${raw}". Keys use letters, digits, ".", "_", "/" and "-".`);
  }
  return key;
}

export function parseLabelSelector(source: string): LabelSelector {
  const tokens = source.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new LabelSelectorError('Selector is empty. Use "*" to select every agent.');
  }
  const terms: LabelSelectorTerm[] = [];
  for (const token of tokens) {
    const negate = token.startsWith("!");
    const body = negate ? token.slice(1) : token;
    if (body === "*") {
      if (negate) throw new LabelSelectorError('"!*" selects nothing. Remove it.');
      terms.push({ kind: "all", negate: false });
      continue;
    }
    if (!body) throw new LabelSelectorError(`Selector term "${token}" is empty.`);
    const colon = body.indexOf(":");
    if (colon < 0) {
      terms.push({ kind: "present", key: normalizeKey(body, token), negate });
      continue;
    }
    const key = normalizeKey(body.slice(0, colon), token);
    const values = body.slice(colon + 1).split(",").map((value) => value.trim().toLowerCase()).filter(Boolean);
    if (values.length === 0) {
      throw new LabelSelectorError(`Selector term "${token}" has no value after ":". Write "${key}" to require the key, or "${key}:a,b" for values.`);
    }
    terms.push({ kind: "values", key, values: [...new Set(values)], negate });
  }
  return { source: tokens.join(" "), terms };
}

function termHolds(term: LabelSelectorTerm, labels: AgentLabelSet, aliases?: AgentLabelSet): boolean {
  if (term.kind === "all") return true;
  const values = labels.get(term.key);
  if (term.kind === "present") return values !== undefined;
  const aliasValues = aliases?.get(term.key);
  return term.values.some((value) => Boolean(values?.has(value) || aliasValues?.has(value)));
}

/**
 * Whether a label set satisfies a selector. `aliases` are extra values a
 * value term also accepts (a host's node id beside its name) without being
 * shown as labels.
 */
export function matchesSelector(selector: LabelSelector, labels: AgentLabelSet, aliases?: AgentLabelSet): boolean {
  return selector.terms.every((term) => termHolds(term, labels, aliases) !== term.negate);
}

export interface AgentLabelSource {
  /** Stored labels on the agent record (`ActorIdentity.labels`). */
  readonly labels?: readonly string[] | null;
  /** The endpoint node's name; the `host` label falls back to `hostId` without one. */
  readonly host?: string | null;
  /** The endpoint node's id. Matched by `host:` terms through `deriveAgentLabelAliases`. */
  readonly hostId?: string | null;
  readonly harness?: string | null;
  readonly projectRoot?: string | null;
  readonly branch?: string | null;
  readonly state?: string | null;
}

function basename(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

/**
 * Build an agent's label set from its built-in facts and stored labels.
 *
 * Built-ins: `host`, `harness`, `project` (basename of the project root),
 * `branch` (when known) and `state`. A stored `a:b` is key `a`, value `b`; a
 * stored bare tag `x` is key `x` with no value.
 */
export function deriveAgentLabels(source: AgentLabelSource): Map<string, Set<string>> {
  const labels = new Map<string, Set<string>>();
  const add = (rawKey: string, rawValue?: string | null) => {
    const key = rawKey.trim().toLowerCase();
    if (!key) return;
    let values = labels.get(key);
    if (!values) {
      values = new Set<string>();
      labels.set(key, values);
    }
    const value = rawValue?.trim().toLowerCase();
    if (value) values.add(value);
  };
  const host = source.host?.trim() || source.hostId?.trim();
  if (host) add("host", host);
  if (source.harness?.trim()) add("harness", source.harness);
  if (source.projectRoot?.trim()) {
    const project = basename(source.projectRoot);
    if (project) add("project", project);
  }
  if (source.branch?.trim()) add("branch", source.branch);
  if (source.state?.trim()) add("state", source.state);
  for (const stored of source.labels ?? []) {
    if (typeof stored !== "string" || !stored.trim()) continue;
    const colon = stored.indexOf(":");
    if (colon < 0) add(stored);
    else add(stored.slice(0, colon), stored.slice(colon + 1));
  }
  return labels;
}

/**
 * Values a selector also accepts for an agent without listing them as labels:
 * `host:<node id>` matches an agent whose `host` label is the node name.
 */
export function deriveAgentLabelAliases(source: Pick<AgentLabelSource, "hostId">): Map<string, Set<string>> {
  const aliases = new Map<string, Set<string>>();
  const hostId = source.hostId?.trim().toLowerCase();
  if (hostId) aliases.set("host", new Set([hostId]));
  return aliases;
}

/** Flatten a label set for display: `key:value` per value, bare `key` for tags. */
export function formatAgentLabels(labels: AgentLabelSet): string[] {
  const out: string[] = [];
  for (const [key, values] of [...labels.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (values.size === 0) out.push(key);
    else for (const value of [...values].sort()) out.push(`${key}:${value}`);
  }
  return out;
}

/** The label keys a selector names (`*` names none). */
export function selectorKeys(selector: LabelSelector): Set<string> {
  const keys = new Set<string>();
  for (const term of selector.terms) if (term.kind !== "all") keys.add(term.key);
  return keys;
}

/**
 * The selector without the terms on `keys`. Every term must hold, so an agent
 * that fails this narrower selector fails the whole one: a cheap prefilter
 * before costly labels are worked out.
 */
export function selectorWithoutKeys(selector: LabelSelector, keys: ReadonlySet<string>): LabelSelector {
  return { source: selector.source, terms: selector.terms.filter((term) => term.kind === "all" || !keys.has(term.key)) };
}

/** What a label provider knows about one candidate agent. */
export interface AgentLabelProviderSubject {
  readonly agentId: string;
  /** Checkout paths to read, best first (endpoint cwd, then project root). Empty for a remote agent. */
  readonly checkoutPaths: readonly string[];
  /** The branch the agent's card or endpoint reports, if any. */
  readonly branch?: string;
  /** Whether the agent's endpoint is on this host. A provider must not read another host's paths. */
  readonly local: boolean;
}

export interface AgentLabelProviderResult {
  /** Labels per agent id: `[key, value]`, or `[key]` for a bare tag. */
  readonly labels: ReadonlyMap<string, ReadonlyArray<readonly [string, string?]>>;
  /** Why some labels could not be worked out. The call keeps these as warnings and goes on. */
  readonly warnings?: readonly string[];
}

/**
 * Labels that cost something to work out (a file read, a `gh` call). The
 * runtime asks a provider only when the parsed selector names one of its
 * `keys`, and only about agents that already pass every other term. Built-in
 * labels never come from a provider.
 */
export interface AgentLabelProvider {
  readonly id: string;
  readonly keys: readonly string[];
  resolve(subjects: readonly AgentLabelProviderSubject[]): Promise<AgentLabelProviderResult>;
}

/** The providers a selector needs: those owning a key it names. */
export function providersForSelector(selector: LabelSelector, providers: readonly AgentLabelProvider[]): AgentLabelProvider[] {
  const keys = selectorKeys(selector);
  return providers.filter((provider) => provider.keys.some((key) => keys.has(key.toLowerCase())));
}

/** Add provider labels to a derived label set, lowercased like built-ins. */
export function addAgentLabels(labels: Map<string, Set<string>>, entries: ReadonlyArray<readonly [string, string?]>): void {
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    let values = labels.get(key);
    if (!values) {
      values = new Set<string>();
      labels.set(key, values);
    }
    const value = rawValue?.trim().toLowerCase();
    if (value) values.add(value);
  }
}
