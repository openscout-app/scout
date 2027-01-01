import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import {
  CLUE_LIMITS, MEMORY_EVIDENCE_KINDS, MEMORY_PROPOSAL_LIMITS, MEMORY_PROPOSAL_SCHEMA,
  defaultMemoryProposalExpiry, formatClueScope, isMemoryProposalScope, parseClue,
  resolveProposalVerdict, validateMemoryProposal, validateProposalBatch,
  type MemoryEvidenceRef, type MemoryProposal, type MemoryProposalBatch, type MemoryProposalScope,
  type MemoryProposalValidation, type ScoutClue,
} from "@openscout/protocol";

import { resolveOpenScoutHomeForEnv } from "../support-paths.js";
import { MEMORY_TRUST_LEVELS, readMemoryScopeFiles, MemoryValidationError, type MemoryEntry } from "./store.js";

const MAX_JSON_BYTES = 256 * 1024;
const MAX_TITLE_BYTES = 512;
const MAX_CLUE_FILES = 2000;
const DAY = 86_400_000;

export interface PendingMemoryProposalOptions {
  env?: NodeJS.ProcessEnv;
  /** Explicit Scout home, not the user's login directory. */
  home?: string;
  now?: number;
  scope?: string;
}

export interface SupervisedDreamOptions extends PendingMemoryProposalOptions {
  scope: string;
  windowDays?: number;
  maxProposals?: number;
  /** Replaces local mining, even when empty. Input order sets priority. */
  candidates?: MemoryProposal[];
  dryRun?: boolean;
  runId?: string;
}

function invalid(message: string): never {
  throw new MemoryValidationError("invalid_memory_proposal", message);
}

function check(result: MemoryProposalValidation): void {
  if (!result.ok) invalid(result.errors.join("; "));
}

function proposalScope(scope: string): MemoryProposalScope {
  if (!isMemoryProposalScope(scope)) invalid("Proposal scope must be repo:*, workspace:*, role:* or room:*.");
  return scope;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function directory(path: string, create = false): boolean {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) invalid(`Expected a directory, not a link or file: ${path}`);
  return !!stat;
}

function locations({ home, env = process.env, now = Date.now() }: PendingMemoryProposalOptions) {
  if (!Number.isSafeInteger(now) || now < 0) invalid("now must be a non-negative safe integer.");
  if (home !== undefined && !home.trim()) invalid("Expected a non-empty Scout home path.");
  const root = resolve(home ?? resolveOpenScoutHomeForEnv(env));
  const memory = join(root, "memory");
  const proposalsDir = join(memory, "proposals");
  const resolved = join(proposalsDir, "resolved");
  directory(root);
  directory(memory);
  directory(proposalsDir);
  directory(resolved);
  return { root, memory, proposalsDir, resolved, now };
}
type Locations = ReturnType<typeof locations>;

// Never open a FIFO for reading. Recheck the descriptor and bound the read
// even if the file changes between discovery and open.
function readText(path: string, limit: number): string {
  const file = lstatSync(path);
  if (!file.isFile() || file.size > limit) invalid(`Expected a regular file of at most ${limit} bytes: ${path}`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) invalid("Expected a bounded regular file.");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) break;
      offset += count;
    }
    if (offset !== stat.size) invalid("File changed while reading; retry.");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

const BATCH_FIELDS = ["schema", "runId", "generatedAt", "proposals"];
const PROPOSAL_FIELDS = [
  "schema", "id", "scope", "kind", "title", "body", "evidence", "targetFile", "patch", "generatedAt", "expiresAt",
];
const EVIDENCE_FIELDS = ["kind", "ref"];

function requireOnlyFields(value: unknown, fields: readonly string[], label: string): void {
  if (!value || typeof value !== "object") invalid(`Expected an object for ${label}.`);
  const proto = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null)
    || !Reflect.ownKeys(value).every((key) => typeof key === "string" && fields.includes(key))) {
    invalid(`Expected a plain object with no unknown fields for ${label}.`);
  }
}

function canonicalProposal(candidate: MemoryProposal): MemoryProposal {
  requireOnlyFields(candidate, PROPOSAL_FIELDS, "proposal");
  check(validateMemoryProposal(candidate));
  const { schema, id, scope, kind, title, body, evidence, targetFile, patch, generatedAt, expiresAt } = candidate;
  for (const item of evidence) requireOnlyFields(item, EVIDENCE_FIELDS, "evidence");
  return {
    schema, id, scope, kind, title, body, evidence: evidence.map(({ kind, ref }) => ({ kind, ref })),
    ...(targetFile === undefined ? {} : { targetFile }),
    ...(patch === undefined ? {} : { patch }),
    generatedAt, expiresAt,
  };
}

function readProposals(path: string, allowArray: boolean): MemoryProposal[] {
  const data = JSON.parse(readText(path, MAX_JSON_BYTES));
  if (allowArray && Array.isArray(data)) return data.map(canonicalProposal);
  if (Array.isArray(data?.proposals)) {
    requireOnlyFields(data, BATCH_FIELDS, "batch");
    check(validateProposalBatch(data));
    return data.proposals.map(canonicalProposal);
  }
  return [canonicalProposal(data)];
}

/** Read and validate --from input, including candidates beyond the run limit. */
export function readMemoryProposalCandidates(path: string): MemoryProposal[] {
  return readProposals(path, true);
}

function hasReceipt(paths: Locations, id: string): boolean {
  return !!lstatSync(join(paths.resolved, `${sha256(id)}.json`), { throwIfNoEntry: false });
}

function scanInbox(paths: Locations) {
  const pending = new Map<string, MemoryProposal | null>();
  let skipped = 0;
  const names = directory(paths.proposalsDir) ? readdirSync(paths.proposalsDir) : [];
  for (const name of names) {
    if (name.startsWith(".") || !name.endsWith(".json")) continue;
    let items;
    try {
      items = readProposals(join(paths.proposalsDir, name), false);
    } catch {
      skipped++;
      continue;
    }
    for (const proposal of items) {
      const verdict = resolveProposalVerdict(proposal, { now: paths.now, actorIsOperator: false });
      if (verdict.status !== "pending" || hasReceipt(paths, proposal.id)) {
        skipped++;
        continue;
      }
      // Reserve ambiguous IDs globally, including across scope filters.
      if (pending.has(proposal.id)) {
        skipped += pending.get(proposal.id) ? 2 : 1;
        pending.set(proposal.id, null);
      } else {
        pending.set(proposal.id, proposal);
      }
    }
  }
  return { pending, skipped };
}

export function listPendingMemoryProposals(options: PendingMemoryProposalOptions = {}) {
  if (options.scope !== undefined) proposalScope(options.scope);
  const paths = locations(options);
  const { pending, skipped } = scanInbox(paths);
  const proposals = [...pending.values()].filter((p): p is MemoryProposal =>
    p !== null && (!options.scope || p.scope === options.scope));
  proposals.sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { proposals, skipped, proposalsDir: paths.proposalsDir };
}

function contentKey({ title, body }: Pick<MemoryProposal, "title" | "body">): string {
  return JSON.stringify([title, body].map((s) => s.trim().replace(/\s+/g, " ").toLowerCase()));
}

function boundedText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (Buffer.byteLength(trimmed) <= limit) return trimmed;
  const bytes = Buffer.alloc(limit);
  const written = bytes.write(trimmed); // Buffer.write never splits a UTF-8 character.
  return bytes.toString("utf8", 0, written);
}

function boundedBody(text: string): string {
  return boundedText(text, MEMORY_PROPOSAL_LIMITS.maxBodyBytes);
}

function validRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 512 && !/[\x00-\x1f\x7f-\x9f]/.test(ref);
}

function evidenceFrom(source: string[]): MemoryEvidenceRef[] {
  const evidence: MemoryEvidenceRef[] = [];
  for (const value of source) {
    const match = /^(\w+)(?::| +)(.+)$/.exec(value);
    if (!match) continue;
    const kind = MEMORY_EVIDENCE_KINDS.find((k) => k === match[1]);
    const ref = match[2].trim();
    if (kind && validRef(ref)) evidence.push({ kind, ref });
    if (evidence.length === MEMORY_PROPOSAL_LIMITS.maxEvidenceRefs) break;
  }
  return evidence;
}

function draft(scope: MemoryProposalScope, generatedAt: number, kind: "keep_clue" | "promote_concept",
  rawTitle: string, body: string, evidence: MemoryEvidenceRef[]): MemoryProposal {
  const title = boundedText(rawTitle, MAX_TITLE_BYTES);
  const id = sha256(JSON.stringify([scope, kind, contentKey({ title, body })])).slice(0, 32);
  return {
    schema: MEMORY_PROPOSAL_SCHEMA, id, scope, kind, title, body, evidence,
    generatedAt, expiresAt: defaultMemoryProposalExpiry(generatedAt),
  };
}

function matchesClue(scope: MemoryProposalScope, clue: ScoutClue): boolean {
  if (!scope.startsWith("repo:")) return formatClueScope(clue.scope) === scope;
  // Flat scopes match the last segment. Never drop an explicitly requested owner.
  const repo = scope.slice(5);
  const project = clue.project.toLowerCase();
  return project === repo || project.endsWith(`/${repo}`);
}

function clueFiles(root: string): string[] {
  const files: string[] = [];
  function visit(dir: string, prefix: string, depth: number) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return; // A missing or unreadable clue directory does not invalidate its siblings.
    }
    for (const name of names.sort()) {
      if (files.length >= MAX_CLUE_FILES) break;
      if (name.startsWith(".")) continue;
      const path = join(dir, name);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory() && depth < 6) visit(path, `${prefix}${name}/`, depth + 1);
      else if (stat?.isFile() && name.endsWith(".md")) files.push(prefix + name);
    }
  }
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) visit(root, "", 0);
  return files;
}

function mine(paths: Locations, scope: MemoryProposalScope, days: number, entries: MemoryEntry[]): MemoryProposal[] {
  const { now } = paths;
  const recent = (time: number) => time >= now - days * DAY && time <= now;
  const candidates: MemoryProposal[] = [];
  const root = join(paths.root, "clues");
  for (const file of clueFiles(root)) {
    let parsed;
    try {
      parsed = parseClue(readText(join(root, file), CLUE_LIMITS.fileBytes));
    } catch {
      continue;
    }
    if (!parsed.ok) continue;
    const { clue } = parsed;
    if (!matchesClue(scope, clue) || !recent(clue.writtenAt) || now >= clue.expiresAt) continue;
    const evidence = evidenceFrom(clue.source);
    if (!evidence.length) {
      const ref = `clue:${file}`;
      if (!validRef(ref)) continue;
      evidence.push({ kind: "record", ref });
    }
    const title = Array.from(clue.body.split(/\r?\n/, 1)[0]).slice(0, 120).join("");
    candidates.push(draft(scope, now, "keep_clue", title, boundedBody(clue.body), evidence));
  }
  for (const entry of entries) {
    if (!recent(entry.updatedAt) && !recent(entry.verifiedAt)) continue;
    const expiring = entry.ttlAt !== null && entry.ttlAt - now <= 2 * DAY;
    const sourced = !entry.pinned && (entry.trust === "receipt" || entry.trust === "inferred") && entry.sourceRef;
    if (!expiring && !sourced) continue;
    const body = boundedBody(entry.body);
    if (!body) continue;
    candidates.push(draft(scope, now, "promote_concept", entry.title, body, [
      { kind: "record", ref: `memory:${entry.id}` },
      ...evidenceFrom(entry.sourceRef ? [entry.sourceRef] : []),
    ]));
  }
  return candidates;
}

function entryKey(entry: MemoryEntry): string {
  return contentKey({ title: boundedText(entry.title, MAX_TITLE_BYTES), body: boundedBody(entry.body) });
}

function dreamInputs(paths: Locations, scope: MemoryProposalScope) {
  const entries: MemoryEntry[] = [];
  const cooling = new Set<string>();
  const pinned = new Set<string>();
  const cutoff = paths.now - 14 * DAY;
  for (const entry of readMemoryScopeFiles(paths.memory, scope)) {
    if (entry.forgottenAt !== null || entry.supersededBy !== null) {
      // Supersede stamps updatedAt; a later forget starts a new window.
      if ((entry.forgottenAt ?? entry.updatedAt) > cutoff) {
        cooling.add(entryKey(entry));
      }
    } else if (entry.ttlAt === null || entry.ttlAt > paths.now) {
      if (entry.pinned && entry.ttlAt === null) pinned.add(entryKey(entry));
      entries.push(entry);
    }
  }
  // Preserve radar priority when the proposal budget cuts off the tail.
  entries.sort((a, b) => MEMORY_TRUST_LEVELS.indexOf(a.trust) - MEMORY_TRUST_LEVELS.indexOf(b.trust)
    || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { entries, cooling, pinned };
}

function publish(paths: Locations, batch: MemoryProposalBatch, text: string): string {
  directory(paths.root, true);
  directory(paths.memory, true);
  directory(paths.proposalsDir, true);
  const target = join(paths.proposalsDir, `${batch.runId}.json`);
  // A single exclusive staging name serializes publishers across run IDs.
  // Recheck the inbox under that lock in case another run just queued our IDs.
  const temp = join(paths.proposalsDir, ".dream.tmp");
  let fd: number;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      invalid("Another dream is publishing. Retry later or check for a stale proposals/.dream.tmp file.");
    }
    throw error;
  }
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    directory(paths.resolved);
    const { pending } = scanInbox(paths);
    if (batch.proposals.some(({ id }) => pending.has(id) || hasReceipt(paths, id))) {
      invalid("Proposal inbox changed; retry the preview.");
    }
    try {
      linkSync(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        invalid("Proposal run already exists; choose another runId.");
      }
      throw error;
    }
    return target;
  } finally {
    try { unlinkSync(temp); } catch { /* Preserve the publication result. */ }
  }
}

export function runSupervisedDream(options: SupervisedDreamOptions) {
  const scope = proposalScope(options.scope);
  const paths = locations(options);
  const { now } = paths;
  const { windowDays = 7, maxProposals = MEMORY_PROPOSAL_LIMITS.maxProposalsPerRun } = options;
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > 90) invalid("windowDays must be 1..90.");
  if (!Number.isInteger(maxProposals) || maxProposals < 1 || maxProposals > MEMORY_PROPOSAL_LIMITS.maxProposalsPerRun) {
    invalid(`maxProposals must be 1..${MEMORY_PROPOSAL_LIMITS.maxProposalsPerRun}.`);
  }
  if (options.candidates !== undefined && !Array.isArray(options.candidates)) invalid("candidates must be an array.");
  const { entries, cooling, pinned } = dreamInputs(paths, scope);
  const candidates = options.candidates ?? mine(paths, scope, windowDays, entries);
  const { pending } = scanInbox(paths);
  const proposals: MemoryProposal[] = [];
  for (const input of candidates) {
    const candidate = canonicalProposal(input);
    if (candidate.scope !== scope) invalid("Candidate scope does not match the requested scope.");
    const key = contentKey(candidate);
    if (proposals.length >= maxProposals || candidate.expiresAt <= now
      || pending.has(candidate.id) || hasReceipt(paths, candidate.id)
      || (candidate.kind !== "update_guidance" && cooling.has(key))
      || (candidate.kind === "promote_concept" && pinned.has(key))) continue;
    pending.set(candidate.id, candidate);
    candidate.generatedAt = now;
    candidate.expiresAt = Math.min(candidate.expiresAt, defaultMemoryProposalExpiry(now));
    proposals.push(candidate);
  }

  const stamp = new Date(now).toJSON()?.replace(/[^0-9TZ]/g, "") ?? String(now);
  const runId = options.runId ?? `dream-${stamp}-${sha256(JSON.stringify([scope, proposals])).slice(0, 12)}`;
  if (typeof runId !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,79}$/.test(runId)) {
    invalid("runId must be a non-hidden slug of 1..80 letters, digits, dots, underscores or hyphens.");
  }
  const batch: MemoryProposalBatch = { schema: MEMORY_PROPOSAL_SCHEMA, runId, generatedAt: now, proposals };
  check(validateProposalBatch(batch));
  const text = JSON.stringify(batch) + "\n";
  if (Buffer.byteLength(text) > MAX_JSON_BYTES) invalid("Batch exceeds 256 KiB; reduce maxProposals or input size.");
  const dryRun = options.dryRun !== false;
  const outputPath = !dryRun && proposals.length ? publish(paths, batch, text) : null;
  return { batch, skipped: candidates.length - proposals.length, dryRun, written: outputPath !== null, outputPath };
}
