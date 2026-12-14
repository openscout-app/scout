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
]);

const FORBIDDEN_BOOLEAN_KEYS = new Set([
  "autoApprove",
  "auto_approve",
  "bypassPermissions",
  "bypass_permissions",
  "skipPermissions",
  "skip_permissions",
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

/**
 * Recursively inspect a manifest, adapter config, or port object for any
 * setting that enables adapter-level auto-approval.
 */
export function assertNoAutoApproveConfig(
  value: unknown,
  adapterId: string,
  path: string = "config",
  depth: number = 0,
): void {
  if (depth > 8 || value === null || value === undefined || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoAutoApproveConfig(value[i], adapterId, `${path}[${i}]`, depth + 1);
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
      assertNoAutoApproveConfig(entry, adapterId, nextPath, depth + 1);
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

export interface WrapHarnessAdapterOptions {
  readonly defaultResponder?: DecisionResponder;
  readonly driftMeter?: DriftMeter;
}

/**
 * Wrap any HarnessAdapter with Scout's mandatory boundary invariants:
 * - Enforces no-auto-approve on config, port metadata, and live decision callbacks
 * - Bounds observed event summaries to <= 512 UTF-8 bytes
 * - Validates rawRef adapterId and SHA-256 format, and enforces stale checks on resolve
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
        detail: `rawRef belongs to "${ref?.adapterId ?? "<missing>"}", not "${adapter.id}"`,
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
        return {
          ok: false,
          reason: "stale",
          detail: `sha256 mismatch: expected ${ref.sha256}, resolved ${result.sha256}`,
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
          detail: `generation mismatch: expected ${String(ref.generation)}, resolved ${String(result.generation)}`,
        };
      }
    }
    return result;
  };

  const wrappedObserve: HarnessObservePort | undefined = adapter.observe
    ? {
        supportsFile: adapter.observe.supportsFile?.bind(adapter.observe),
        resolveRawRef,
        async observe(target: ObserveTarget): Promise<ObserveResult> {
          const rawResult = await adapter.observe!.observe(target);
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
        ...(adapter.observe.tail
          ? {
              async *tail(target: ObserveTarget): AsyncIterable<ObservedHarnessEvent> {
                for await (const event of adapter.observe!.tail!(target)) {
                  const normalized = validateAndNormalizeEvent(adapter.id, event);
                  driftMeter.record(normalized);
                  yield normalized;
                }
              },
            }
          : {}),
      }
    : undefined;

  const wrappedDecide: HarnessDecidePort | undefined = adapter.decide
    ? {
        translatePrompt(nativePrompt: unknown): CoreDecisionRequest {
          const request = adapter.decide!.translatePrompt(nativePrompt);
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
          return await adapter.decide!.applyDecision(request, safeDecision);
        },
        ...(adapter.decide.onDecisionRequest
          ? {
              onDecisionRequest(responder: DecisionResponder): () => void {
                return adapter.decide!.onDecisionRequest!(async (request) => {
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
