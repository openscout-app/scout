import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import {
  DeputyRuleLeaseSchema, evaluateDeputyRule, type DeputyEvaluation, type DeputyRequest, type DeputyRuleLease,
} from "@openscout/protocol";
import { assertTestIsolatedUserData, resolveOpenScoutHome } from "./support-paths.js";

// Only the operator's host configuration beside crew.json supplies authority.
// Never load a project override or accept rules, approval or time over HTTP.
const config = z.strictObject({ version: z.literal(1), rules: z.array(z.unknown()) });

function readOptional(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

type EvaluationRecord =
  | { kind: "preview"; at: number; request: DeputyRequest; result: DeputyEvaluation }
  | { kind: "approved"; at: number; request: DeputyRequest; result: DeputyEvaluation; createdAt: number; id: string }
  | { kind: "undo"; at: number; supersedes: string };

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
    const raw = readOptional(join(this.home, "deputy.json"));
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
    if (!id.trim() || prior) throw new Error("Expected a new deputy evaluation id.");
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
    const history = this.history();
    const undone = new Set(history.flatMap(entry => entry.kind === "undo" ? [entry.supersedes] : []));
    for (const entry of history) {
      if (entry.kind !== "approved" || entry.result.matchedRuleId !== id || entry.createdAt !== rule.createdAt
        || entry.request.effect !== rule.effect || entry.request.scope !== rule.scope) continue;
      rule.fireCount++;
      if (undone.has(entry.id)) rule.undoCount++;
    }
    return rule;
  }

  private matched(rules: unknown[], id: string): DeputyRuleLease {
    const matches = rules.filter(rule => rule && typeof rule === "object" && "id" in rule && rule.id === id);
    if (matches.length !== 1) throw new Error("Expected one deputy rule with this id.");
    return DeputyRuleLeaseSchema.parse(matches[0]);
  }

  private history(): EvaluationRecord[] {
    const raw = readOptional(join(this.home, "logs", "deputy-evaluations.jsonl"));
    return raw ? raw.trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  }

  private append(entry: EvaluationRecord): void {
    if (this.home === resolveOpenScoutHome()) assertTestIsolatedUserData("record deputy evaluation", "OPENSCOUT_HOME");
    const dir = join(this.home, "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "deputy-evaluations.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
  }
}
