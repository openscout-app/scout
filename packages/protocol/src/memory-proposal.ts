/**
 * scout.memory-proposal/v1 — Supervised Dreaming.
 *
 * A scheduled consolidation run may propose memory changes. It never applies
 * them. Each proposal carries provenance (scope, evidence) and waits for an
 * operator verdict. A proposal that nobody answers before `expiresAt` lapses
 * to `discard`, so nothing is promoted silently.
 */

export const MEMORY_PROPOSAL_SCHEMA = "scout.memory-proposal/v1" as const;

export const MEMORY_PROPOSAL_LIMITS = Object.freeze({
  maxProposalsPerRun: 7,
  maxBodyBytes: 2048,
  maxEvidenceRefs: 8,
  defaultKeepDays: 14,
});

export const MEMORY_PROPOSAL_KINDS = ["promote_concept", "keep_clue", "update_guidance"] as const;
export type MemoryProposalKind = (typeof MEMORY_PROPOSAL_KINDS)[number];

export const MEMORY_PROPOSAL_SCOPE_PREFIXES = ["repo:", "workspace:", "role:", "room:"] as const;
export type MemoryProposalScope = `${(typeof MEMORY_PROPOSAL_SCOPE_PREFIXES)[number]}${string}`;

export const MEMORY_EVIDENCE_KINDS = ["session", "pr", "commit", "record"] as const;
export type MemoryEvidenceKind = (typeof MEMORY_EVIDENCE_KINDS)[number];

export interface MemoryEvidenceRef {
  kind: MemoryEvidenceKind;
  ref: string;
}

export interface MemoryProposal {
  schema: typeof MEMORY_PROPOSAL_SCHEMA;
  id: string;
  scope: MemoryProposalScope;
  kind: MemoryProposalKind;
  title: string;
  body: string;
  evidence: MemoryEvidenceRef[];
  /** Repository-relative file a guidance edit targets. Required for `update_guidance`. */
  targetFile?: string;
  /** Unified diff for `targetFile`. Proposed only; never applied by the run. */
  patch?: string;
  /** Epoch milliseconds. */
  generatedAt: number;
  /** Epoch milliseconds. Unanswered proposals lapse to `discard` at this time. */
  expiresAt: number;
}

export interface MemoryProposalBatch {
  schema: typeof MEMORY_PROPOSAL_SCHEMA;
  runId: string;
  generatedAt: number;
  proposals: MemoryProposal[];
}

export const MEMORY_PROPOSAL_VERDICTS = ["promote", "keep_14d", "discard"] as const;
export type MemoryProposalVerdict = (typeof MEMORY_PROPOSAL_VERDICTS)[number];

export type MemoryProposalResolution =
  | { status: "resolved"; verdict: MemoryProposalVerdict; source: "operator" }
  | { status: "lapsed"; verdict: "discard"; source: "expiry" }
  | { status: "pending" }
  | { status: "refused"; reason: string };

export interface MemoryProposalValidationOptions {
  /** Returns true when an evidence ref resolves to a real session, PR, commit, or record. */
  resolveEvidence?: (ref: MemoryEvidenceRef) => boolean;
}

export type MemoryProposalValidation = { ok: true } | { ok: false; errors: string[] };

const DAY_MS = 24 * 60 * 60 * 1000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function memoryProposalBodyBytes(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

export function isMemoryProposalScope(value: unknown): value is MemoryProposalScope {
  return typeof value === "string"
    && MEMORY_PROPOSAL_SCOPE_PREFIXES.some((prefix) => value.startsWith(prefix) && value.slice(prefix.length).trim().length > 0);
}

export function isMemoryProposalKind(value: unknown): value is MemoryProposalKind {
  return (MEMORY_PROPOSAL_KINDS as readonly unknown[]).includes(value);
}

export function isMemoryProposalVerdict(value: unknown): value is MemoryProposalVerdict {
  return (MEMORY_PROPOSAL_VERDICTS as readonly unknown[]).includes(value);
}

/** Expiry for a proposal generated at `generatedAt` with the default keep window. */
export function defaultMemoryProposalExpiry(generatedAt: number): number {
  return generatedAt + MEMORY_PROPOSAL_LIMITS.defaultKeepDays * DAY_MS;
}

export function validateMemoryProposal(
  proposal: MemoryProposal,
  options: MemoryProposalValidationOptions = {},
): MemoryProposalValidation {
  const errors: string[] = [];
  const p = proposal as Partial<MemoryProposal> | null | undefined;
  if (!p || typeof p !== "object") return { ok: false, errors: ["proposal must be an object"] };
  if (p.schema !== MEMORY_PROPOSAL_SCHEMA) errors.push(`schema must be ${MEMORY_PROPOSAL_SCHEMA}`);
  if (!isNonEmptyString(p.id)) errors.push("id is required");
  if (!isMemoryProposalScope(p.scope)) errors.push("scope must be repo:*, workspace:*, role:*, or room:*");
  if (!isMemoryProposalKind(p.kind)) errors.push("kind must be promote_concept, keep_clue, or update_guidance");
  if (!isNonEmptyString(p.title)) errors.push("title is required");
  if (!isNonEmptyString(p.body)) {
    errors.push("body is required");
  } else if (memoryProposalBodyBytes(p.body) > MEMORY_PROPOSAL_LIMITS.maxBodyBytes) {
    errors.push(`body exceeds ${MEMORY_PROPOSAL_LIMITS.maxBodyBytes} UTF-8 bytes`);
  }
  if (!Array.isArray(p.evidence) || p.evidence.length === 0) {
    errors.push("evidence must contain at least one ref");
  } else {
    if (p.evidence.length > MEMORY_PROPOSAL_LIMITS.maxEvidenceRefs) {
      errors.push(`evidence exceeds ${MEMORY_PROPOSAL_LIMITS.maxEvidenceRefs} refs`);
    }
    p.evidence.forEach((ref, index) => {
      if (!ref || !(MEMORY_EVIDENCE_KINDS as readonly unknown[]).includes(ref.kind) || !isNonEmptyString(ref.ref)) {
        errors.push(`evidence[${index}] must be a session, pr, commit, or record ref`);
      } else if (options.resolveEvidence && !options.resolveEvidence(ref)) {
        errors.push(`evidence[${index}] does not resolve: ${ref.kind}:${ref.ref}`);
      }
    });
  }
  if (p.kind === "update_guidance" && !isNonEmptyString(p.targetFile)) {
    errors.push("update_guidance requires targetFile");
  }
  if (p.patch !== undefined && !isNonEmptyString(p.targetFile)) errors.push("patch requires targetFile");
  if (p.targetFile !== undefined && (!isNonEmptyString(p.targetFile)
    || /^(?:[\\/]|[A-Za-z]:)/.test(p.targetFile) || p.targetFile.includes("\0") || p.targetFile.split(/[\\/]/).includes(".."))) {
    errors.push("targetFile must be a repository-relative path");
  }
  if (typeof p.generatedAt !== "number" || !Number.isFinite(p.generatedAt)) errors.push("generatedAt must be a finite number");
  if (typeof p.expiresAt !== "number" || !Number.isFinite(p.expiresAt)) {
    errors.push("expiresAt must be a finite number");
  } else if (typeof p.generatedAt === "number" && p.expiresAt <= p.generatedAt) {
    errors.push("expiresAt must be after generatedAt");
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function validateProposalBatch(
  batch: MemoryProposalBatch,
  options: MemoryProposalValidationOptions = {},
): MemoryProposalValidation {
  const errors: string[] = [];
  const b = batch as Partial<MemoryProposalBatch> | null | undefined;
  if (!b || typeof b !== "object") return { ok: false, errors: ["batch must be an object"] };
  if (b.schema !== MEMORY_PROPOSAL_SCHEMA) errors.push(`schema must be ${MEMORY_PROPOSAL_SCHEMA}`);
  if (!isNonEmptyString(b.runId)) errors.push("runId is required");
  if (typeof b.generatedAt !== "number" || !Number.isFinite(b.generatedAt)) errors.push("generatedAt must be a finite number");
  if (!Array.isArray(b.proposals)) {
    errors.push("proposals must be an array");
  } else {
    if (b.proposals.length > MEMORY_PROPOSAL_LIMITS.maxProposalsPerRun) {
      errors.push(`batch exceeds ${MEMORY_PROPOSAL_LIMITS.maxProposalsPerRun} proposals per run`);
    }
    const seen = new Set<string>();
    b.proposals.forEach((proposal, index) => {
      const result = validateMemoryProposal(proposal, options);
      if (!result.ok) errors.push(...result.errors.map((error) => `proposals[${index}]: ${error}`));
      if (proposal && isNonEmptyString(proposal.id)) {
        if (seen.has(proposal.id)) errors.push(`proposals[${index}]: duplicate id ${proposal.id}`);
        seen.add(proposal.id);
      }
    });
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export interface ResolveProposalVerdictInput {
  now: number;
  operatorDecision?: MemoryProposalVerdict;
  actorIsOperator: boolean;
}

/**
 * Pure verdict resolution. Only the operator resolves a proposal. An operator
 * decision made before expiry wins. At or after expiry the proposal lapses to
 * `discard`; a late decision cannot promote it.
 */
export function resolveProposalVerdict(
  proposal: Pick<MemoryProposal, "expiresAt">,
  input: ResolveProposalVerdictInput,
): MemoryProposalResolution {
  const expired = input.now >= proposal.expiresAt;
  if (input.operatorDecision !== undefined) {
    if (!input.actorIsOperator) return { status: "refused", reason: "only the operator can resolve a memory proposal" };
    if (!isMemoryProposalVerdict(input.operatorDecision)) {
      return { status: "refused", reason: `unknown verdict: ${String(input.operatorDecision)}` };
    }
    if (!expired) return { status: "resolved", verdict: input.operatorDecision, source: "operator" };
  }
  if (expired) return { status: "lapsed", verdict: "discard", source: "expiry" };
  return { status: "pending" };
}
