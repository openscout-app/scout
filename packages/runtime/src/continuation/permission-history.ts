import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { CollaborationRecord } from "@openscout/protocol";
import { decideNativeToolSupervisor, guardedCall } from "../permission-supervisor.js";
import { loadContinuationPolicy, projectRuleRoot, type ContinuationPolicyFile } from "./grants.js";
import { parsePermissionRule, permissionToolName } from "./rules.js";
import { appendPermissionRule, PermissionRuleError, readPermissionLog, type PermissionRecordRow } from "./permission-log.js";
import { redactSecrets } from "./redact.js";

type Choice = { value: string; label: string };
export type HistoricalPermission = {
  id: string; at: number; title: string; project: string | null; version: string | null;
  choices: Choice[]; answer: string | null; outcome: string; rules: string[]; savedRules: string[];
};
type Lookup = (id: string) => CollaborationRecord | undefined;
const labels = new Map([["once", "Allow once"], ["project", "Save project rule"], ["user", "Save to user settings"], ["deny", "Deny"]]);
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Only literal targets go through the exact-match suggestion. A pattern is
 * offered only if the original harness itself supplied it as an allow rule. */
function ruleCandidates(native: Record<string, unknown>, row: PermissionRecordRow, project: string | null, choices: Choice[], policy: ContinuationPolicyFile): string[] {
  if (!project || !isAbsolute(project) || resolve(project) === sep) return [];
  if (choices.length && !choices.some(choice => choice.value === "once")) return [];
  const offered = choices.some(choice => choice.value === "project") && Array.isArray(native.alwaysRules) ? native.alwaysRules.filter((rule): rule is string =>
    typeof rule === "string" && rule.length < 300 && !rule.includes("…") && !rule.includes("[redacted]") &&
    parsePermissionRule(rule) !== null && redactSecrets(rule) === rule) : [];
  const display = object(native.display);
  const tool = permissionToolName(typeof native.tool === "string" ? native.tool : row.tool ?? "");
  const target = display.command ?? display.target ?? row.command;
  if ((!display.command && !display.target && row.command?.length === 500) || (typeof target === "string" && (/[\x00-\x1f\x7f…]|\[redacted\]/iu.test(target) || redactSecrets(target) !== target))) return [];
  const literal = typeof target === "string" && target.trim() && !target.includes("*");
  let exact: string | undefined;
  if (literal && tool === "Bash" && target !== "(no command)") exact = `Bash(${target})`;
  if (literal && ["Read", "Edit", "Write"].includes(tool) && !target.includes("?") && isAbsolute(target)) {
    const path = relative(project, target);
    if (path && path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path)) exact = `${tool}(/${resolve(target)})`;
  }
  if (exact && parsePermissionRule(exact)) offered.unshift(exact);
  if (!offered.length) return [];

  const value = typeof target === "string" ? target : null;
  const call = { tool, command: tool === "Bash" ? value : null, path: ["Read", "Edit", "Write"].includes(tool) ? value : null };
  if (guardedCall(call, project)) return [];
  const root = projectRuleRoot(project);
  // Try each alternative independently. An overlapping allow already saved for
  // this project must not mask another effective choice from the same menu.
  const others = Object.fromEntries(Object.entries(policy.projectRules ?? {}).map(([folder, lists]) => [folder, { ...lists, allow: [] }]));
  return [...new Set(offered)].filter(rule => {
    const preview = { ...policy, projectRules: { ...others, [root]: { ...others[root], allow: [rule] } } };
    const verdict = decideNativeToolSupervisor({ projectRoot: resolve(project), toolName: tool, toolInput: { command: call.command, path: call.path, url: value } }, preview);
    return verdict.act === "continue" && verdict.rule === rule && verdict.list === "allow"
      && verdict.ruleScope === `project:${root}` && !verdict.overrides?.length;
  });
}

/** The allow rules already kept for a project: its own, its repository's, and those on its grant. */
function savedProjectAllows(policy: ContinuationPolicyFile, project: string): Set<string> {
  const folders = new Set([resolve(project), projectRuleRoot(project)]);
  return new Set([
    ...Object.entries(policy.projectRules ?? {}).flatMap(([folder, lists]) => folders.has(folder) ? lists.allow ?? [] : []),
    ...policy.grants.flatMap(grant => grant.scope === "project" && folders.has(grant.path) ? grant.permissions?.allow ?? [] : []),
  ]);
}

/** Start with this host's audit, then join the recorded choices and settled answer by request ID. */
type Files = { policyPath: string; auditPath: string };
export function permissionHistory(files: Files, lookup: Lookup, id?: string, after?: string) {
  let pastCursor = !after;
  const policy = loadContinuationPolicy(files.policyPath);
  const seen = new Set<string>();
  const result: HistoricalPermission[] = [];
  for (const row of readPermissionLog({ limit: 5000 }, files.auditPath)) {
    if (!row.requestId || (id && row.requestId !== id) || seen.has(row.requestId)) continue;
    seen.add(row.requestId);
    if (!pastCursor) { pastCursor = row.requestId === after; continue; }
    const record = lookup(row.requestId);
    if (record?.state === "open" || (!record && row.decision === "asked")) continue;
    const request = object(record?.metadata?.permissionRequest);
    const native = object(request.native);
    const display = object(native.display);
    const project = typeof request.projectRoot === "string" ? request.projectRoot : row.project ?? null;
    const version = typeof request.version === "string" ? request.version :
      createHash("sha256").update(JSON.stringify([row.requestId, row.at, row.tool, row.command, project])).digest("hex");
    const customLabels = object(request.decisionLabels ?? row.choiceLabels);
    const choices = (Array.isArray(request.decisions) ? request.decisions : row.choices ?? []).flatMap(value => {
      if (typeof value !== "string" || !labels.has(value)) return [];
      return [{ value, label: typeof customLabels[value] === "string" ? customLabels[value] as string : labels.get(value)! }];
    });
    const answer = record?.kind === "question" && record.state === "closed" && labels.has(record.answer ?? "")
      ? record.answer! : row.outcome === "sent" && row.answer && labels.has(row.answer) ? row.answer : null;
    const title = redactSecrets(typeof display.command === "string" ? display.command : typeof display.target === "string" ? display.target : row.command || record?.summary || row.tool || "Permission request");
    const rules = ruleCandidates(native, row, project, choices, policy);
    const saved = rules.length && project ? savedProjectAllows(policy, project) : new Set<string>();
    const savedRules = rules.filter(rule => saved.has(rule));
    result.push({ id: row.requestId, at: row.at, title, project, version, choices, answer,
      outcome: answer ? (row.via === "watcher" ? "Watcher decision" : "Answered") : row.outcome === "failed" ? "Delivery unconfirmed" : "Closed without a confirmed choice",
      rules, savedRules });
    if (id || result.length === 61) break;
  }
  const requests = result.slice(0, 60);
  return { requests, next: result.length > 60 ? requests[59]!.id : null };
}

export function saveHistoricalRule(input: { id: string; project: string; version: string; rule: string }, files: Files, lookup: Lookup) {
  if (!input || typeof input.id !== "string" || !input.id) throw new PermissionRuleError("A saved request is required.");
  const [source] = permissionHistory(files, lookup, input.id).requests;
  if (!source || source.version !== input.version || source.project !== input.project || !source.rules.includes(input.rule)) {
    throw new PermissionRuleError("This saved request or rule changed. Reopen its history before saving.");
  }
  if (source.savedRules.includes(input.rule)) return { added: false };
  const { added } = appendPermissionRule({ list: "allow", rule: input.rule, project: input.project }, files.policyPath, files.auditPath);
  return { added };
}
