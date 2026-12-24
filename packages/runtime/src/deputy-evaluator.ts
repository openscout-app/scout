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
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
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
    return raw === undefined ? [] : config.parse(JSON.parse(raw)).rules;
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
    rule.fireCount = 0;
    rule.undoCount = 0;
    const history = this.history();
    const undone = new Set(history.flatMap(entry => entry.kind === "undo" ? [entry.supersedes] : []));
    const seenApproved = new Set<string>();
    for (const entry of history) {
      if (entry.kind !== "approved" || seenApproved.has(entry.id)
        || entry.result.matchedRuleId !== id || entry.createdAt !== rule.createdAt
        || entry.request.effect !== rule.effect || entry.request.scope !== rule.scope) continue;
      seenApproved.add(entry.id);
      rule.fireCount++;
      if (undone.has(entry.id)) rule.undoCount++;
    }
    return rule;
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
