/**
 * Says who a planned worker will reach: the harness, the exact model and the
 * account, and whether the account's own model list names that model.
 *
 * A model in Scout's published catalog is one Scout offers. It does not prove
 * that an account can use it, so catalog membership never reads as verified.
 */
import {
  normalizeScoutLaunchableHarness,
  normalizeScoutRuntimeModel,
  SCOUT_RUNTIME_CATALOG,
  scoutRuntimeHarness,
  validateScoutRuntimeTuple,
  type FlightRecord,
  type ScoutOwnedRuntimeCatalog,
  type WorkPlanResolvedWorker,
  type WorkPlanWorkerAnswer,
  type WorkPlanWorkerRoute,
} from "@openscout/protocol";

import { resolveLaunchRuntime } from "./broker-runtime-profiles.js";
import type { HarnessAccounts } from "./harness-accounts.js";
import { MODEL_FAMILY_ALIAS_HARNESS, PROVIDER_IN_MODEL_ID_HARNESSES } from "./harness-adapter/coding-agent-descriptors.js";

export interface WorkRouteFacts {
  catalog?: ScoutOwnedRuntimeCatalog;
  accounts: HarnessAccounts;
}

export interface WorkModelCandidate {
  harness: string;
  model: string;
  label: string;
}

export type WorkModelNameResolution =
  | { kind: "match"; candidate: WorkModelCandidate }
  | { kind: "ambiguous"; candidates: WorkModelCandidate[] }
  | { kind: "unknown"; candidates: WorkModelCandidate[] };

const slug = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, "-");
const tail = (model: string): string => model.slice(model.lastIndexOf("/") + 1);

function harnessLabel(harness: string, facts: WorkRouteFacts): string {
  return scoutRuntimeHarness(harness, facts.catalog)?.label ?? harness;
}

/** Every model Scout can name: its catalog, then each account's own list. */
function knownModels(facts: WorkRouteFacts): Array<WorkModelCandidate & { names: Set<string> }> {
  const known = new Map<string, WorkModelCandidate & { names: Set<string> }>();
  const add = (harness: string, model: string, label?: string, version?: string) => {
    const key = `${harness}/${model}`.toLowerCase();
    const entry = known.get(key) ?? { harness, model, label: label ?? tail(model), names: new Set<string>() };
    for (const name of [model, tail(model), label, version]) {
      // A bare number such as 5.6 names a release of several families.
      if (name && /[a-z]/i.test(name)) entry.names.add(slug(name));
    }
    known.set(key, entry);
  };
  for (const harness of (facts.catalog ?? SCOUT_RUNTIME_CATALOG).harnesses) {
    if (!harness.enabled || harness.listed === false) continue;
    for (const model of harness.models) {
      if (model.enabled) add(harness.id, model.id, model.label, model.version);
    }
    for (const model of facts.accounts[harness.id]?.models ?? []) {
      if (!model.hidden) add(harness.id, model.id, model.label);
    }
  }
  return [...known.values()];
}

/** Match a bare worker name such as `k3` against the models Scout knows. */
export function resolveWorkModelName(name: string, facts: WorkRouteFacts): WorkModelNameResolution {
  const wanted = slug(name);
  const known = knownModels(facts);
  const plain = ({ harness, model, label }: WorkModelCandidate): WorkModelCandidate => ({ harness, model, label });
  // `sonnet` means the newest Sonnet, the same alias a launch resolves.
  const family = normalizeScoutRuntimeModel(MODEL_FAMILY_ALIAS_HARNESS, wanted, facts.catalog);
  const matches = family.ok && family.resolved !== wanted
    ? known.filter((entry) => entry.harness === MODEL_FAMILY_ALIAS_HARNESS && entry.model === family.resolved)
    : known.filter((entry) => entry.names.has(wanted));
  if (matches.length === 1) return { kind: "match", candidate: plain(matches[0]!) };
  if (matches.length > 1) return { kind: "ambiguous", candidates: matches.map(plain) };
  return {
    kind: "unknown",
    candidates: known.filter((entry) => [...entry.names].some((candidate) => candidate.includes(wanted))).map(plain),
  };
}

/** The reason delivery would refuse this launch, from the check it runs. */
function launchRefusal(
  launch: { harness: string; model: string | null; reasoningEffort?: string | null },
  catalog: ScoutOwnedRuntimeCatalog | undefined,
): string | undefined {
  return validateScoutRuntimeTuple({ ...launch, session: "new" }, undefined, catalog)[0]?.message;
}

/** One line per candidate, each starting with a worker name that can be pasted. */
export function describeWorkModelCandidates(candidates: readonly WorkModelCandidate[], facts: WorkRouteFacts): string {
  return candidates.map((candidate) => {
    const where = `${candidate.label} on ${harnessLabel(candidate.harness, facts)}`;
    return launchRefusal(candidate, facts.catalog)
      ? `  ${candidate.harness}  (${where}; Scout cannot select a model there, so the account default answers)`
      : `  ${candidate.harness}/${candidate.model}  (${where})`;
  }).join("\n");
}

function accountFor(harness: string, model: string | null, facts: WorkRouteFacts): string | null {
  const label = facts.accounts[harness]?.label;
  if (label) return label;
  if (PROVIDER_IN_MODEL_ID_HARNESSES.has(harness) && model?.includes("/")) {
    return `${model.slice(0, model.indexOf("/"))} (${harnessLabel(harness, facts)} provider)`;
  }
  return null;
}

/** The account's models that share a word with the one it does not list. */
function nearModels(model: string, listed: readonly { id: string }[]): string {
  const words = slug(tail(model)).split("-").filter((word) => /\d/.test(word));
  const near = listed.filter(({ id }) => slug(id).split(/[-/]/).some((word) => words.includes(word)));
  return near.length ? ` It lists ${near.map(({ id }) => id).join(", ")}.` : "";
}

export function describeWorkerRoute(worker: WorkPlanResolvedWorker, facts: WorkRouteFacts): WorkPlanWorkerRoute {
  const launch = resolveLaunchRuntime(worker, facts.catalog);
  const harness = normalizeScoutLaunchableHarness(launch.harness) ?? launch.harness;
  const { model } = launch;
  const label = harness ? harnessLabel(harness, facts) : null;
  const refusal = harness
    ? launchRefusal({ harness, model, reasoningEffort: worker.reasoningEffort }, facts.catalog)
    : undefined;
  const base = { harness, harnessLabel: label, model, pinned: model !== null, ...(refusal ? { refusal } : {}) };
  if (!harness || !label) {
    return {
      ...base, account: null, availability: "not_verified",
      detail: worker.agentTarget
        ? `The agent ${worker.agentTarget} keeps its own harness and model.`
        : "The runtime picks the harness at launch.",
    };
  }
  if (worker.host) {
    return {
      ...base, account: null, availability: "not_verified",
      detail: `Scout has not read the accounts on ${worker.host}.`,
    };
  }
  const known = facts.accounts[harness];
  const account = accountFor(harness, model, facts);
  if (!model) {
    return { ...base, account, availability: "not_verified", detail: `${label} picks the model when it starts.` };
  }
  if (!known?.models) {
    return {
      ...base, account, availability: "not_verified",
      detail: `Scout has no list of the models this ${label} account can use.`,
    };
  }
  const listed = known.models.some(({ id }) => id.toLowerCase() === model.toLowerCase());
  return {
    ...base, account,
    availability: listed ? "verified" : "not_listed",
    detail: listed
      ? `${label}'s model list for this account includes it.`
      : `${label}'s model list for this account does not include ${model}.${nearModels(model, known.models)}`,
    ...(known.listedAt === undefined ? {} : { listedAt: known.listedAt }),
  };
}

/** What a plan says up front about workers Scout could not confirm. */
export function unconfirmedRouteWarnings(workers: readonly WorkPlanResolvedWorker[]): string[] {
  const seen = new Set<string>();
  const open: string[] = [];
  const refused: string[] = [];
  for (const worker of workers) {
    const { route } = worker;
    // Pool items repeat their worker, so each worker is named once.
    const name = worker.item ? worker.raw : worker.label;
    if (!route || seen.has(name)) continue;
    seen.add(name);
    if (route.refusal) refused.push(`The runtime will refuse ${name}: ${route.refusal}.`);
    else if (!route.pinned) open.push(`${name} (model not pinned)`);
    else if (route.availability === "not_listed") open.push(`${name} (${route.model} is not in the account's model list)`);
    else if (route.availability === "not_verified") open.push(`${name} (${route.model} not verified for the account)`);
  }
  return [...refused, ...(open.length ? [`Not confirmed before launch: ${open.join(", ")}.`] : [])];
}

/** Providers and harnesses decorate one id: a provider prefix, a date, or a context size. */
function sameModel(a: string, b: string): boolean {
  const plain = (model: string) => model.toLowerCase().replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "");
  const [left, right] = [plain(a), plain(b)];
  return left === right || (left.includes("/") !== right.includes("/") && tail(left) === tail(right));
}

/** What a completed flight's harness reported, against what the runtime launched. */
export function workerAnswer(flight: FlightRecord | undefined): WorkPlanWorkerAnswer | null {
  if (flight?.state !== "completed") return null;
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const resolution = record(record(flight.metadata?.dispatchAck).executionResolution);
  const field = (dimension: "harness" | "model", key: "observed" | "resolved"): string | null => {
    const value = record(resolution[dimension])[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const harness = field("harness", "observed");
  const model = field("model", "observed");
  const sent = { harness: field("harness", "resolved"), model: field("model", "resolved") };
  if (!harness && !model && !sent.harness && !sent.model) return null;
  const canonical = (value: string) => normalizeScoutLaunchableHarness(value) ?? value.toLowerCase();
  return {
    harness, model, sent,
    substituted: Boolean((harness && sent.harness && canonical(harness) !== canonical(sent.harness))
      || (model && sent.model && !sameModel(model, sent.model))),
  };
}
