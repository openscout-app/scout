import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

import {
  DeputyRuleLeaseSchema, evaluateDeputyRule, type DeputyEvaluation, type DeputyRequest, type DeputyRuleLease,
} from "@openscout/protocol";
import { assertTestIsolatedUserData, resolveOpenScoutHome } from "./support-paths.js";

// Only the operator's host configuration beside crew.json supplies authority.
// Never load a project override or accept rules, approval or time over HTTP.
const config = z.strictObject({ version: z.literal(1), rules: z.array(z.unknown()) });
const MAX_POLICY_BYTES = 1024 * 1024;
const EVAL_ID = /^[^\x00-\x1f]{1,256}$/;

function readRegularOptional(path: string, maxBytes?: number): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Expected a regular file in deputy state.");
    if (maxBytes !== undefined && stat.size > maxBytes) throw new Error("Deputy policy file exceeds size limit.");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export type DeputyLeaseList = {
  leases: (DeputyRuleLease & { expired: boolean; remainingMs: number; pending: boolean })[];
  invalid: { index: number; reason: string }[];
};

type EvaluationRecord =
  | { kind: "preview"; at: number; request: DeputyRequest; result: DeputyEvaluation }
  | { kind: "approved"; at: number; request: DeputyRequest; result: DeputyEvaluation; createdAt: number; id: string }
  | { kind: "undo"; at: number; supersedes: string };

function parseEvaluationRecord(value: unknown): EvaluationRecord | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.at !== "number" || !Number.isFinite(entry.at)) return null;
  if (entry.kind === "undo") {
    return typeof entry.supersedes === "string" && entry.supersedes.length > 0
      ? { kind: "undo", at: entry.at, supersedes: entry.supersedes }
      : null;
  }
  if (entry.kind === "approved") {
    const req = entry.request as Record<string, unknown> | null | undefined;
    const res = entry.result as Record<string, unknown> | null | undefined;
    if (
      typeof entry.id !== "string" || !entry.id
      || typeof entry.createdAt !== "number" || !Number.isSafeInteger(entry.createdAt)
      || !req || typeof req !== "object" || typeof req.effect !== "string" || typeof req.scope !== "string"
      || !res || typeof res !== "object" || typeof res.matchedRuleId !== "string"
    ) return null;
    return entry as EvaluationRecord;
  }
  if (entry.kind === "preview") return entry as EvaluationRecord;
  return null;
}

/**
 * No action or undo executor. Preview is read-only. Explicit recordings stay
 * separate from the decision ledger: a preview isn't a decision made on the
 * operator's behalf. Usage is folded by lease, never written into policy.
 */
export class DeputyEvaluator {
  private readonly home: string;
  private readonly now: () => number;

  constructor(options: { home?: string; now?: () => number } = {}) {
    this.home = options.home ?? resolveOpenScoutHome();
    this.now = options.now ?? Date.now;
  }

  private rules(): unknown[] {
    const raw = readRegularOptional(join(this.home, "deputy.json"), MAX_POLICY_BYTES);
    if (raw === undefined) return [];
    try {
      return config.parse(JSON.parse(raw)).rules;
    } catch {
      throw new Error("Invalid deputy.json: expected a version 1 policy with a rules array.");
    }
  }

  preview(request: DeputyRequest): DeputyEvaluation {
    return evaluateDeputyRule(request, this.rules(), { now: this.now(), dryRun: true });
  }

  recordPreview(request: DeputyRequest): DeputyEvaluation {
    const at = this.now();
    const result = evaluateDeputyRule(request, this.rules(), { now: at, dryRun: true });
    this.append({ kind: "preview", at, request, result });
    return result;
  }

  /** Trusted runtime only. Re-evaluate the current lease, not a caller's verdict. */
  recordApproved(request: DeputyRequest, id: string): DeputyEvaluation {
    const at = this.now();
    const rules = this.rules();
    const result = evaluateDeputyRule(request, rules, { now: at });
    if (result.verdict !== "allow") return result;
    const rule = this.matched(rules, result.matchedRuleId!);
    const prior = this.history().find(entry => entry.kind === "approved" && entry.id === id);
    if (!id.trim() || id !== id.trim() || !EVAL_ID.test(id) || prior) throw new Error("Expected a new deputy evaluation id.");
    this.append({ kind: "approved", id, at, request, result, createdAt: rule.createdAt });
    return result;
  }

  recordUndo(id: string): void {
    const history = this.history();
    if (!history.some(entry => entry.kind === "approved" && entry.id === id)) throw new Error("Unknown deputy evaluation.");
    if (history.some(entry => entry.kind === "undo" && entry.supersedes === id)) return;
    this.append({ kind: "undo", at: this.now(), supersedes: id });
  }

  lease(id: string): DeputyRuleLease {
    const rule = this.matched(this.rules(), id);
    this.foldUsage(new Map([[id, rule]]));
    return rule;
  }

  /** Report every policy slot, including ambiguous matches the evaluator would refuse. */
  listLeases(): DeputyLeaseList {
    const rules = this.rules();
    const now = this.now();
    if (!Number.isSafeInteger(now)) throw new Error("Invalid deputy lease clock.");
    const ids = new Map<string, number>();
    const targets = new Map<string, number>();
    const target = (effect: string, scope: string) => JSON.stringify([effect, scope]);
    // Even a malformed sibling can make an otherwise valid rule ambiguous.
    for (const raw of rules) {
      if (!raw || typeof raw !== "object") continue;
      const slot = raw as Record<string, unknown>;
      const id = Object.hasOwn(slot, "id") ? slot.id : undefined;
      const effect = Object.hasOwn(slot, "effect") ? slot.effect : undefined;
      const scope = Object.hasOwn(slot, "scope") ? slot.scope : undefined;
      if (typeof id === "string") ids.set(id, (ids.get(id) ?? 0) + 1);
      if (typeof effect === "string" && typeof scope === "string") {
        const key = target(effect, scope);
        targets.set(key, (targets.get(key) ?? 0) + 1);
      }
    }

    const valid = new Map<string, DeputyRuleLease>();
    const invalid: DeputyLeaseList["invalid"] = [];
    rules.forEach((raw, index) => {
      const parsed = DeputyRuleLeaseSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        invalid.push({ index, reason: [issue.path.join("."), issue.message].filter(Boolean).join(": ") });
        return;
      }
      const rule = parsed.data;
      if (ids.get(rule.id) !== 1) invalid.push({ index, reason: "Ambiguous deputy rule id." });
      else if (targets.get(target(rule.effect, rule.scope)) !== 1) invalid.push({ index, reason: "Ambiguous effect and scope." });
      else valid.set(rule.id, rule);
    });
    if (valid.size) this.foldUsage(valid);
    const leases = [...valid.values()].map(rule => ({
      ...rule, expired: now >= rule.expiresAt, pending: now < rule.createdAt, remainingMs: Math.max(0, rule.expiresAt - now),
    }));
    return { leases, invalid };
  }

  private foldUsage(rules: Map<string, DeputyRuleLease>): void {
    for (const rule of rules.values()) {
      rule.fireCount = 0;
      rule.undoCount = 0;
    }
    const history = this.history();
    const undone = new Set(history.flatMap(entry => entry.kind === "undo" ? [entry.supersedes] : []));
    const seenApproved = new Set<string>();
    for (const entry of history) {
      if (entry.kind !== "approved" || seenApproved.has(entry.id)) continue;
      const rule = rules.get(entry.result.matchedRuleId!);
      if (!rule || entry.createdAt !== rule.createdAt
        || entry.request.effect !== rule.effect || entry.request.scope !== rule.scope) continue;
      seenApproved.add(entry.id);
      rule.fireCount++;
      if (undone.has(entry.id)) rule.undoCount++;
    }
  }

  private matched(rules: unknown[], id: string): DeputyRuleLease {
    const matches = rules.filter(rule => rule && typeof rule === "object" && Object.hasOwn(rule, "id") && (rule as Record<string, unknown>).id === id);
    if (matches.length !== 1) throw new Error("Expected one deputy rule with this id.");
    return DeputyRuleLeaseSchema.parse(matches[0]);
  }

  private history(): EvaluationRecord[] {
    const raw = readRegularOptional(join(this.home, "logs", "deputy-evaluations.jsonl"));
    if (!raw) return [];
    const records: EvaluationRecord[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = parseEvaluationRecord(JSON.parse(trimmed));
        if (parsed) records.push(parsed);
      } catch {
        // Ignore torn or corrupted JSONL lines so undo and lease checks remain available.
      }
    }
    return records;
  }

  private append(entry: EvaluationRecord): void {
    if (resolve(this.home) === resolve(resolveOpenScoutHome())) assertTestIsolatedUserData("record deputy evaluation", "OPENSCOUT_HOME");
    const dir = join(this.home, "logs");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "deputy-evaluations.jsonl");
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error("Expected a regular file for deputy evaluations log.");
      let prefix = "";
      if (stat.size > 0) {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, stat.size - 1);
        if (last[0] !== 0x0a) prefix = "\n";
      }
      writeSync(fd, prefix + JSON.stringify(entry) + "\n", null, "utf8");
    } finally {
      closeSync(fd);
    }
  }
}
