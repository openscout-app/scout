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

function termHolds(term: LabelSelectorTerm, labels: AgentLabelSet): boolean {
  if (term.kind === "all") return true;
  const values = labels.get(term.key);
  if (term.kind === "present") return values !== undefined;
  if (!values) return false;
  return term.values.some((value) => values.has(value));
}

export function matchesSelector(selector: LabelSelector, labels: AgentLabelSet): boolean {
  return selector.terms.every((term) => termHolds(term, labels) !== term.negate);
}

export interface AgentLabelSource {
  /** Stored labels on the agent record (`ActorIdentity.labels`). */
  readonly labels?: readonly string[] | null;
  /** Host name(s) for the agent's endpoint node: node name, then node id. */
  readonly hosts?: readonly (string | null | undefined)[];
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
  for (const host of source.hosts ?? []) {
    if (host?.trim()) add("host", host);
  }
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

/** Flatten a label set for display: `key:value` per value, bare `key` for tags. */
export function formatAgentLabels(labels: AgentLabelSet): string[] {
  const out: string[] = [];
  for (const [key, values] of [...labels.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (values.size === 0) out.push(key);
    else for (const value of [...values].sort()) out.push(`${key}:${value}`);
  }
  return out;
}
