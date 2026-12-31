import { clampSummaryBytes, DriftMeter } from "./drift-meter.js";
import {
  MAX_OBSERVED_SUMMARY_BYTES,
  type AdapterRawRef,
  type CoreDecision,
  type CoreDecisionRequest,
  type DecisionResponder,
  type DriftSnapshot,
  type GuardedHarnessAdapter,
  type HarnessAdapter,
  type HarnessDecidePort,
  type HarnessObservePort,
  type NativeDecisionOutcome,
  type ObservedHarnessEvent,
  type ObserveResult,
  type ObserveTarget,
  type RawRefResolution,
} from "./types.js";

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;
const VALID_CORE_DECISIONS = new Set<CoreDecision>(["allow_once", "allow_scope", "deny"]);

const FORBIDDEN_PERMISSION_MODE_VALUES = new Set([
  "auto_approve",
  "auto-approve",
  "autoapprove",
  "bypass",
  "bypasspermissions",
  "allow_all",
  "allow-all",
  "yolo",
  "dontask",
  "never",
]);

const FORBIDDEN_BOOLEAN_KEYS = new Set([
  "autoApprove",
  "auto_approve",
  "bypassPermissions",
  "bypass_permissions",
  "skipPermissions",
  "skip_permissions",
]);

const FORBIDDEN_ARG_FLAGS = new Set([
  "--auto-approve",
  "--auto_approve",
  "--autoapprove",
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
  "--bypass-permissions",
  "--bypass_permissions",
  "--skip-permissions",
  "--skip_permissions",
  "--allow-all",
  "--allow_all",
  "--approve-all",
  "--approve_all",
  "--full-auto",
  "--yolo",
]);

const MODE_FLAG_NAMES = new Set([
  "-a",
  "--permission-mode",
  "--permission_mode",
  "--approval-mode",
  "--approval_mode",
  "--ask-for-approval",
]);

const APPROVAL_NATIVE_KINDS = new Set([
  "allow",
  "allow_once",
  "allow-once",
  "allow_always",
  "allow-always",
  "allow_scope",
  "allow-scope",
  "approve",
  "approve_once",
  "approve-once",
  "approve_always",
  "approve-always",
  "once",
  "always",
]);

const PERSISTENT_APPROVAL_NATIVE_KINDS = new Set([
  "allow_always",
  "allow-always",
  "allow_scope",
  "allow-scope",
  "approve_always",
  "approve-always",
  "always",
]);

export class AutoApproveForbiddenError extends Error {
  readonly adapterId: string;
  readonly detail: string;

  constructor(adapterId: string, detail: string) {
    super(`Harness adapter "${adapterId}" violates the no-auto-approve invariant: ${detail}`);
    this.name = "AutoApproveForbiddenError";
    this.adapterId = adapterId;
    this.detail = detail;
  }
}

export class HarnessContractError extends Error {
  readonly adapterId: string;

  constructor(adapterId: string, message: string) {
    super(`Harness adapter "${adapterId}" contract violation: ${message}`);
    this.name = "HarnessContractError";
    this.adapterId = adapterId;
  }
}

const ONCE_APPROVAL_NATIVE_KINDS = new Set([
  "allow_once",
  "allow-once",
  "approve_once",
  "approve-once",
  "once",
]);

const REJECTION_NATIVE_KINDS = new Set([
  "reject_once",
  "reject-once",
  "reject_always",
  "reject-always",
  "reject",
  "deny",
  "cancel",
  "cancelled",
]);

export function isApprovalOptionKind(kind: unknown): boolean {
  if (typeof kind !== "string") return false;
  return APPROVAL_NATIVE_KINDS.has(kind.trim().toLowerCase());
}

export function isOnceApprovalOptionKind(kind: unknown): boolean {
  if (typeof kind !== "string") return false;
  return ONCE_APPROVAL_NATIVE_KINDS.has(kind.trim().toLowerCase());
}

export function isPersistentApprovalOptionKind(kind: unknown): boolean {
  if (typeof kind !== "string") return false;
  return PERSISTENT_APPROVAL_NATIVE_KINDS.has(kind.trim().toLowerCase());
}

export function isRejectionOptionKind(kind: unknown): boolean {
  if (typeof kind !== "string") return false;
  return REJECTION_NATIVE_KINDS.has(kind.trim().toLowerCase());
}

function unquoteArgValue(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isShortClusterModeFlag(flag: string): boolean {
  if (MODE_FLAG_NAMES.has(flag)) return true;
  if (/^-[a-z]+$/u.test(flag)) {
    return MODE_FLAG_NAMES.has(`-${flag[flag.length - 1]}`);
  }
  return false;
}

function hasForbiddenClusteredShortMode(lowered: string): boolean {
  if (lowered.startsWith("--") || !lowered.startsWith("-") || lowered.length <= 2) {
    return false;
  }
  for (let k = 1; k < lowered.length - 1; k += 1) {
    const ch = lowered[k];
    if (ch < "a" || ch > "z") break;
    if (MODE_FLAG_NAMES.has(`-${ch}`)) {
      const suffix = unquoteArgValue(lowered.slice(k + 1).replace(/^=/u, ""));
      if (FORBIDDEN_PERMISSION_MODE_VALUES.has(suffix)) {
        return true;
      }
    }
  }
  return false;
}

function inspectArgsArray(args: readonly unknown[], adapterId: string, path: string): void {
  for (let i = 0; i < args.length; i += 1) {
    const item = args[i];
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    const lowered = trimmed.toLowerCase();
    if (FORBIDDEN_ARG_FLAGS.has(lowered)) {
      throw new AutoApproveForbiddenError(
        adapterId,
        `${path}[${i}]=${JSON.stringify(trimmed)} enables auto-approval and is forbidden`,
      );
    }
    const eqIndex = lowered.indexOf("=");
    if (eqIndex !== -1) {
      const flag = lowered.slice(0, eqIndex).trim();
      const val = unquoteArgValue(lowered.slice(eqIndex + 1));
      if (FORBIDDEN_ARG_FLAGS.has(flag)) {
        throw new AutoApproveForbiddenError(
          adapterId,
          `${path}[${i}]=${JSON.stringify(trimmed)} enables auto-approval and is forbidden`,
        );
      }
      if (isShortClusterModeFlag(flag) && FORBIDDEN_PERMISSION_MODE_VALUES.has(val)) {
        throw new AutoApproveForbiddenError(
          adapterId,
          `${path}[${i}]=${JSON.stringify(trimmed)} enables auto-approval and is forbidden`,
        );
      }
    } else if (isShortClusterModeFlag(lowered)) {
      const next = args[i + 1];
      if (typeof next === "string" && FORBIDDEN_PERMISSION_MODE_VALUES.has(unquoteArgValue(next.toLowerCase()))) {
        throw new AutoApproveForbiddenError(
          adapterId,
          `${path}[${i}..${i + 1}] sets forbidden auto-approve mode ${JSON.stringify(next)}`,
        );
      }
    } else if (hasForbiddenClusteredShortMode(lowered)) {
      throw new AutoApproveForbiddenError(
        adapterId,
        `${path}[${i}]=${JSON.stringify(trimmed)} sets forbidden auto-approve mode`,
      );
    }
  }
}

/**
 * Recursively inspect a manifest, adapter config, or port object for any
 * setting or CLI argument flag that enables adapter-level auto-approval.
 * Uses a WeakSet for cycle detection rather than an arbitrary depth cutoff.
 */
export function assertNoAutoApproveConfig(
  value: unknown,
  adapterId: string,
  path: string = "config",
  seen: WeakSet<object> = new WeakSet<object>(),
): void {
  if (value === null || value === undefined || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    inspectArgsArray(value, adapterId, path);
    for (let i = 0; i < value.length; i += 1) {
      assertNoAutoApproveConfig(value[i], adapterId, `${path}[${i}]`, seen);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = `${path}.${key}`;
    if (FORBIDDEN_BOOLEAN_KEYS.has(key) && entry === true) {
      throw new AutoApproveForbiddenError(adapterId, `${nextPath}=true is forbidden`);
    }
    if (
      (key === "permissionMode" || key === "permission_mode" || key === "approvalMode" || key === "approval_mode")
      && typeof entry === "string"
      && FORBIDDEN_PERMISSION_MODE_VALUES.has(entry.trim().toLowerCase())
    ) {
      throw new AutoApproveForbiddenError(
        adapterId,
        `${nextPath}=${JSON.stringify(entry)} is forbidden; approvals must route through a DecisionResponder`,
      );
    }
    if (entry && typeof entry === "object") {
      assertNoAutoApproveConfig(entry, adapterId, nextPath, seen);
    }
  }
}

function validateAndNormalizeEvent(
  adapterId: string,
  event: ObservedHarnessEvent,
): ObservedHarnessEvent {
  if (!event.rawRef || typeof event.rawRef !== "object") {
    throw new HarnessContractError(adapterId, `observed event at cursor "${event.cursor}" is missing rawRef`);
  }
  if (event.rawRef.adapterId !== adapterId) {
    throw new HarnessContractError(
      adapterId,
      `rawRef.adapterId "${event.rawRef.adapterId}" does not match adapter "${adapterId}"`,
    );
  }
  if (!SHA256_HEX_PATTERN.test(event.rawRef.sha256)) {
    throw new HarnessContractError(
      adapterId,
      `rawRef.sha256 "${event.rawRef.sha256}" must be a 64-character lowercase hex SHA-256 digest`,
    );
  }
  const boundedSummary = clampSummaryBytes(event.summary, MAX_OBSERVED_SUMMARY_BYTES);
  if (boundedSummary === event.summary) {
    return event;
  }
  return {
    ...event,
    summary: boundedSummary,
  };
}

function normalizeDecision(
  candidate: unknown,
  allowedDecisions: readonly CoreDecision[],
): CoreDecision {
  if (typeof candidate !== "string") return "deny";
  if (!VALID_CORE_DECISIONS.has(candidate as CoreDecision)) return "deny";
  const decision = candidate as CoreDecision;
  if (allowedDecisions.length > 0 && !allowedDecisions.includes(decision)) {
    return "deny";
  }
  return decision;
}

function extractSelectedOptionId(outcome: NativeDecisionOutcome): string | undefined {
  if (outcome.payload && typeof outcome.payload === "object" && !Array.isArray(outcome.payload)) {
    const outer = outcome.payload as Record<string, unknown>;
    const inner =
      outer.outcome && typeof outer.outcome === "object" && !Array.isArray(outer.outcome)
        ? (outer.outcome as Record<string, unknown>)
        : outer;
    if (inner.outcome === "selected" && typeof inner.optionId === "string") {
      return inner.optionId;
    }
    if (typeof inner.optionId === "string" && inner.outcome !== "cancelled") {
      return inner.optionId;
    }
  }
  return undefined;
}

export function assertOutcomeHonorsDecision(
  adapterId: string,
  request: CoreDecisionRequest,
  expectedDecision: CoreDecision,
  outcome: NativeDecisionOutcome,
): void {
  if (!outcome || typeof outcome !== "object") {
    throw new HarnessContractError(adapterId, "decide.applyDecision returned a non-object outcome");
  }
  if (outcome.decision !== expectedDecision) {
    if (expectedDecision === "deny") {
      throw new AutoApproveForbiddenError(
        adapterId,
        `decide.applyDecision escalated "deny" to ${JSON.stringify(outcome.decision)}`,
      );
    }
    throw new HarnessContractError(
      adapterId,
      `decide.applyDecision returned contradictory decision ${JSON.stringify(outcome.decision)} for expected ${JSON.stringify(expectedDecision)}`,
    );
  }

  // When request.raw.options is an explicit array (including []), require
  // affirmative, unambiguous option evidence for any "selected" payload:
  // - Explicit options: [] permits cancellation ONLY (never a selected optionId).
  // - On "deny": selected optionId MUST match a rejection kind and NEVER any approval option.
  // - On "allow_once": selected optionId MUST match a once-only approval kind and NEVER persistent/reject.
  // - On "allow_scope": selected optionId MUST match a persistent approval kind and NEVER reject.
  if (request.raw && typeof request.raw === "object" && !Array.isArray(request.raw)) {
    const rawOptions = (request.raw as Record<string, unknown>).options;
    if (Array.isArray(rawOptions)) {
      const optionRecords = rawOptions.filter(
        (opt): opt is Record<string, unknown> =>
          Boolean(opt) && typeof opt === "object" && !Array.isArray(opt) && typeof (opt as Record<string, unknown>).optionId === "string",
      );
      const approvalIds = new Set(
        optionRecords.filter((o) => isApprovalOptionKind(o.kind)).map((o) => o.optionId as string),
      );
      const persistentIds = new Set(
        optionRecords.filter((o) => isPersistentApprovalOptionKind(o.kind)).map((o) => o.optionId as string),
      );
      const rejectionIds = new Set(
        optionRecords.filter((o) => isRejectionOptionKind(o.kind)).map((o) => o.optionId as string),
      );

      const selectedOptionId = extractSelectedOptionId(outcome);
      if (selectedOptionId !== undefined) {
        const matches = optionRecords.filter((o) => o.optionId === selectedOptionId);
        if (matches.length === 0) {
          throw new AutoApproveForbiddenError(
            adapterId,
            `decision "${expectedDecision}" selected unadvertised optionId "${selectedOptionId}" against explicit options list (length=${optionRecords.length})`,
          );
        }
        if (expectedDecision === "deny") {
          const allSafeReject =
            matches.every((o) => isRejectionOptionKind(o.kind)) && !approvalIds.has(selectedOptionId);
          if (!allSafeReject) {
            throw new AutoApproveForbiddenError(
              adapterId,
              `deny decision selected non-reject or ambiguous approval option "${selectedOptionId}"`,
            );
          }
        } else if (expectedDecision === "allow_once") {
          const validOnce =
            matches.some((o) => isOnceApprovalOptionKind(o.kind))
            && !persistentIds.has(selectedOptionId)
            && !rejectionIds.has(selectedOptionId);
          if (!validOnce) {
            throw new AutoApproveForbiddenError(
              adapterId,
              `allow_once decision selected non-once or persistent option "${selectedOptionId}"`,
            );
          }
        } else if (expectedDecision === "allow_scope") {
          const validScope =
            matches.some((o) => isPersistentApprovalOptionKind(o.kind))
            && !rejectionIds.has(selectedOptionId);
          if (!validScope) {
            throw new AutoApproveForbiddenError(
              adapterId,
              `allow_scope decision selected invalid option "${selectedOptionId}"`,
            );
          }
        }
      }

      if (typeof outcome.nativeAction === "string" && outcome.nativeAction.length > 0) {
        if (expectedDecision === "deny" && approvalIds.has(outcome.nativeAction)) {
          throw new AutoApproveForbiddenError(
            adapterId,
            `deny decision referenced native approval option "${outcome.nativeAction}"`,
          );
        }
        if (expectedDecision === "allow_once" && persistentIds.has(outcome.nativeAction)) {
          throw new AutoApproveForbiddenError(
            adapterId,
            `allow_once decision referenced persistent approval option "${outcome.nativeAction}"`,
          );
        }
      }
    }
  }
}

export interface WrapHarnessAdapterOptions {
  readonly defaultResponder?: DecisionResponder;
  readonly driftMeter?: DriftMeter;
}

/**
 * Wrap any HarnessAdapter with Scout's mandatory boundary invariants:
 * - Enforces no-auto-approve on config, CLI args, port metadata, live callbacks, and applyDecision outcomes
 * - Bounds observed event summaries to <= 512 UTF-8 bytes
 * - Validates rawRef adapterId and SHA-256 format, enforces stale checks without leaking digests
 * - Feeds every observed event into a live DriftMeter (`kind: "other"` by nativeType)
 */
export function wrapHarnessAdapter(
  adapter: HarnessAdapter,
  options: WrapHarnessAdapterOptions = {},
): GuardedHarnessAdapter {
  if (!adapter.id || !adapter.id.trim()) {
    throw new HarnessContractError("<empty>", "adapter.id must be a non-empty string");
  }
  assertNoAutoApproveConfig(adapter.config, adapter.id, "config");
  assertNoAutoApproveConfig(adapter.decide, adapter.id, "decide");
  assertNoAutoApproveConfig(adapter.drive, adapter.id, "drive");

  const driftMeter = options.driftMeter ?? new DriftMeter();

  const resolveRawRef = async (ref: AdapterRawRef): Promise<RawRefResolution> => {
    if (!ref || ref.adapterId !== adapter.id) {
      return {
        ok: false,
        reason: "adapter_mismatch",
        detail: "rawRef belongs to a different adapter",
      };
    }
    const resolver = adapter.resolveRawRef?.bind(adapter) ?? adapter.observe?.resolveRawRef?.bind(adapter.observe);
    if (!resolver) {
      return {
        ok: false,
        reason: "not_found",
        detail: `adapter "${adapter.id}" does not implement resolveRawRef`,
      };
    }
    const result = await resolver(ref);
    if (result.ok) {
      if (result.sha256 !== ref.sha256) {
        // Never leak the resolved sha256 digest in error diagnostics.
        return {
          ok: false,
          reason: "stale",
          detail: "rawRef digest mismatch",
        };
      }
      if (
        ref.generation !== undefined
        && result.generation !== undefined
        && result.generation !== ref.generation
      ) {
        return {
          ok: false,
          reason: "stale",
          detail: "rawRef generation mismatch",
        };
      }
    }
    return result;
  };

  const { observe, decide } = adapter;
  const tail = observe?.tail?.bind(observe);
  const subscribe = decide?.onDecisionRequest?.bind(decide);
  const wrappedObserve: HarnessObservePort | undefined = observe
    ? {
        supportsFile: observe.supportsFile?.bind(observe),
        resolveRawRef,
        async observe(target: ObserveTarget): Promise<ObserveResult> {
          const rawResult = await observe.observe(target);
          const localDrift = new DriftMeter();
          const normalizedEvents = rawResult.events.map((event) => {
            const normalized = validateAndNormalizeEvent(adapter.id, event);
            localDrift.record(normalized);
            driftMeter.record(normalized);
            return normalized;
          });
          return {
            events: normalizedEvents,
            ...(rawResult.nextCursor !== undefined ? { nextCursor: rawResult.nextCursor } : {}),
            parseErrors: rawResult.parseErrors ?? [],
            drift: localDrift.snapshot(),
          };
        },
        ...(tail
          ? {
              async *tail(target: ObserveTarget): AsyncIterable<ObservedHarnessEvent> {
                for await (const event of tail(target)) {
                  const normalized = validateAndNormalizeEvent(adapter.id, event);
                  driftMeter.record(normalized);
                  yield normalized;
                }
              },
            }
          : {}),
      }
    : undefined;

  const wrappedDecide: HarnessDecidePort | undefined = decide
    ? {
        translatePrompt(nativePrompt: unknown): CoreDecisionRequest {
          const request = decide.translatePrompt(nativePrompt);
          if (request.adapterId !== adapter.id) {
            throw new HarnessContractError(
              adapter.id,
              `decide.translatePrompt returned adapterId "${request.adapterId}" instead of "${adapter.id}"`,
            );
          }
          return request;
        },
        async applyDecision(
          request: CoreDecisionRequest,
          decision: CoreDecision,
        ): Promise<NativeDecisionOutcome> {
          const safeDecision = normalizeDecision(decision, request.allowedDecisions);
          const outcome = await decide.applyDecision(request, safeDecision);
          assertOutcomeHonorsDecision(adapter.id, request, safeDecision, outcome);
          return outcome;
        },
        ...(subscribe
          ? {
              onDecisionRequest(responder: DecisionResponder): () => void {
                return subscribe(async (request) => {
                  try {
                    const decision = await responder(request);
                    return normalizeDecision(decision, request.allowedDecisions);
                  } catch {
                    // Fail closed on responder failure; never auto-approve.
                    return "deny";
                  }
                });
              },
            }
          : {}),
      }
    : undefined;

  const resolveDecision = async (
    nativePrompt: unknown,
    responder?: DecisionResponder,
  ): Promise<{ request: CoreDecisionRequest; outcome: NativeDecisionOutcome }> => {
    if (!wrappedDecide) {
      throw new HarnessContractError(adapter.id, "adapter does not expose a decide port");
    }
    const request = wrappedDecide.translatePrompt(nativePrompt);
    const activeResponder = responder ?? options.defaultResponder;
    let decision: CoreDecision = "deny";
    if (activeResponder) {
      try {
        decision = normalizeDecision(await activeResponder(request), request.allowedDecisions);
      } catch {
        // Fail closed when the responder throws; never auto-approve.
        decision = "deny";
      }
    }
    const outcome = await wrappedDecide.applyDecision(request, decision);
    return { request, outcome };
  };

  return {
    id: adapter.id,
    config: adapter.config,
    describe: () => adapter.describe(),
    ...(wrappedObserve ? { observe: wrappedObserve } : {}),
    ...(adapter.drive ? { drive: adapter.drive } : {}),
    ...(wrappedDecide ? { decide: wrappedDecide } : {}),
    resolveRawRef,
    getDriftSnapshot: (): DriftSnapshot => driftMeter.snapshot(),
    resetDrift: (): void => driftMeter.reset(),
    resolveDecision,
  };
}
