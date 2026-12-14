import {
  spawn,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import {
  assertNoAutoApproveConfig,
  assertOutcomeHonorsDecision,
  AutoApproveForbiddenError,
  isApprovalOptionKind,
  isPersistentApprovalOptionKind,
} from "./guard.js";
import { createJsonlObservePort } from "./jsonl-observer.js";
import type {
  CoreDecision,
  CoreDecisionRequest,
  DecisionResponder,
  DriveMessageInput,
  DriveResumeInput,
  DriveSessionHandle,
  DriveStartInput,
  DriveSteerInput,
  DriveTurnResult,
  HarnessAdapter,
  HarnessCapability,
  HarnessDecidePort,
  HarnessDescription,
  HarnessDrivePort,
  HarnessModelInfo,
  NativeDecisionOutcome,
  ObservedEventKind,
} from "./types.js";

const HARNESS_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const ACP_PROTOCOL_VERSION = 1;
const MAX_PROBE_OUTPUT_BYTES = 1024 * 1024;
const MAX_ACP_LINE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_RING_BYTES = 16 * 1024;
const DEFAULT_STOP_GRACE_MS = 500;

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

const ObservedEventKindSchema = z.enum([
  "user",
  "assistant",
  "tool",
  "tool-result",
  "system",
  "decision",
  "other",
]);

const ProbeSpecSchema = z.object({
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().max(30_000).default(5_000),
  pattern: z.string().optional(),
});

const ModelProbeSpecSchema = z.object({
  args: z.array(z.string()).default([]),
  format: z.enum(["json-array", "lines"]).default("lines"),
  timeoutMs: z.number().int().positive().max(30_000).default(5_000),
});

const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  contextWindow: z.number().int().positive().optional(),
  default: z.boolean().optional(),
});

const ObserveManifestSchema = z.object({
  format: z.enum(["jsonl"]).default("jsonl"),
  allowedRoots: z.array(z.string().min(1)).optional(),
  extensions: z.array(z.string().min(1)).optional(),
  typeFields: z.array(z.string().min(1)).optional(),
  timestampFields: z.array(z.string().min(1)).optional(),
  summaryFields: z.array(z.string().min(1)).optional(),
  modelFields: z.array(z.string().min(1)).optional(),
  usageFields: z.array(z.string().min(1)).optional(),
  kindMap: z.record(z.string(), ObservedEventKindSchema).optional(),
});

const DecideManifestSchema = z
  .object({
    allowOnceOptionId: z.string().min(1).default("allow-once"),
    allowScopeOptionId: z.string().min(1).default("allow-always"),
    denyOptionId: z.string().min(1).default("reject-once"),
    allowOnceLabel: z.string().min(1).default("Allow once"),
    allowScopeLabel: z.string().min(1).default("Allow scope"),
    denyLabel: z.string().min(1).default("Deny"),
  })
  .superRefine((val, ctx) => {
    const denyNorm = val.denyOptionId.trim().toLowerCase();
    const onceNorm = val.allowOnceOptionId.trim().toLowerCase();
    const scopeNorm = val.allowScopeOptionId.trim().toLowerCase();
    if (denyNorm === onceNorm || denyNorm === scopeNorm) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "decide.denyOptionId must not collide with allowOnceOptionId or allowScopeOptionId",
      });
    }
    if (onceNorm === scopeNorm) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "decide.allowOnceOptionId must not collide with allowScopeOptionId",
      });
    }
  });

/**
 * Validated JSON manifest schema for `~/.openscout/harnesses/<id>.json`.
 *
 * `permissionMode` is canonicalized (trimmed + lowercased) and strictly limited
 * to `"interactive"` or `"safe_reject"` — no adapter may auto-approve.
 */
export const AcpHarnessManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  id: z.string().regex(HARNESS_ID_REGEX, "Harness id must be a lowercase slug (a-z, 0-9, ., _, -)"),
  displayName: z.string().min(1),
  transport: z.enum(["acp-stdio", "observe-only"]).default("acp-stdio"),
  binary: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  permissionMode: z
    .string()
    .default("interactive")
    .transform((value) => value.trim().toLowerCase())
    .pipe(
      z.enum(["interactive", "safe_reject"], {
        error: 'permissionMode must be "interactive" or "safe_reject" (no adapter may auto-approve)',
      }),
    ),
  capabilities: z.array(z.string().min(1)).optional(),
  versionProbe: ProbeSpecSchema.optional(),
  modelProbe: ModelProbeSpecSchema.optional(),
  models: z.array(ModelDescriptorSchema).default([]),
  observe: ObserveManifestSchema.optional(),
  decide: DecideManifestSchema.optional(),
  requestTimeoutMs: z.number().int().positive().max(600_000).default(30_000),
});

export type AcpHarnessManifest = z.infer<typeof AcpHarnessManifestSchema>;

export function parseAcpHarnessManifest(raw: unknown): AcpHarnessManifest {
  const tentativeId =
    raw && typeof raw === "object" && typeof (raw as Record<string, unknown>).id === "string"
      ? ((raw as Record<string, unknown>).id as string)
      : "<manifest>";
  // Reject any forbidden auto-approve flags, modes, or CLI arguments up front.
  assertNoAutoApproveConfig(raw, tentativeId, "manifest");
  const parsed = AcpHarnessManifestSchema.parse(raw);
  assertNoAutoApproveConfig(parsed, parsed.id, "manifest");
  return parsed;
}

export async function loadAcpHarnessManifestFile(filePath: string): Promise<AcpHarnessManifest> {
  const rawText = await readFile(filePath, "utf8");
  const parsed: unknown = JSON.parse(rawText);
  return parseAcpHarnessManifest(parsed);
}

interface ProbeExecutionResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

async function runAsyncProbe(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  env?: Readonly<Record<string, string>>,
): Promise<ProbeExecutionResult> {
  return await new Promise<ProbeExecutionResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: ProbeExecutionResult) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };

    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(binary, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
        env: env ? { ...process.env, ...env } : process.env,
      });
    } catch (error) {
      finish({
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: null,
      });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore kill error
      }
      finish({ ok: false, stdout, stderr: `${stderr}\nprobe timed out after ${timeoutMs}ms`.trim(), exitCode: null });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_PROBE_OUTPUT_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({ ok: false, stdout, stderr: "probe stdout exceeded size limit", exitCode: null });
        return;
      }
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_PROBE_OUTPUT_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({ ok: false, stdout, stderr: "probe stderr exceeded size limit", exitCode: null });
        return;
      }
      stderr += chunk.toString("utf8");
    });

    child.on("error", (error) => {
      finish({ ok: false, stdout, stderr: error.message, exitCode: null });
    });

    child.on("close", (code) => {
      finish({ ok: code === 0, stdout, stderr, exitCode: code });
    });
  });
}

function parseModelsFromProbe(output: string, format: "json-array" | "lines"): HarnessModelInfo[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  if (format === "json-array") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const models: HarnessModelInfo[] = [];
        for (const item of parsed) {
          if (typeof item === "string" && item.trim()) {
            models.push({ id: item.trim() });
          } else if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
            const rec = item as Record<string, unknown>;
            models.push({
              id: (rec.id as string).trim(),
              ...(typeof rec.label === "string" ? { label: rec.label } : {}),
              ...(typeof rec.contextWindow === "number" ? { contextWindow: rec.contextWindow } : {}),
              ...(typeof rec.default === "boolean" ? { default: rec.default } : {}),
            });
          }
        }
        return models;
      }
    } catch {
      return [];
    }
  }
  return trimmed
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((id) => ({ id }));
}

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

interface ActiveAcpSession {
  readonly sessionId: string;
  nativeSessionId: string | null;
  readonly cwd: string;
  model?: string;
  readonly child: ChildProcessWithoutNullStreams;
  readonly decoder: StringDecoder;
  readonly exitPromise: Promise<void>;
  exited: boolean;
  nextRpcId: number;
  readonly pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  buffer: string;
  stderrTail: string;
  activeTurn: { chunks: string[] } | null;
  closed: boolean;
  cleanupPromise: Promise<void> | null;
}

function defaultCapabilitiesForManifest(manifest: AcpHarnessManifest): HarnessCapability[] {
  if (manifest.capabilities && manifest.capabilities.length > 0) {
    return [...manifest.capabilities];
  }
  const caps: HarnessCapability[] = [];
  if (manifest.observe) {
    caps.push("observe.tail", "observe.replay");
  }
  if (manifest.transport === "acp-stdio" && manifest.binary) {
    caps.push(
      "drive.start",
      "drive.resume",
      "drive.send",
      "drive.steer",
      "drive.interrupt",
      "drive.stop",
      "resume.exact",
      "decide.permission",
    );
  }
  return caps;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const ONCE_APPROVAL_NATIVE_KINDS = new Set([
  "allow_once",
  "allow-once",
  "approve_once",
  "approve-once",
  "once",
]);

function isOnceApprovalOptionKind(kind: unknown): boolean {
  if (typeof kind !== "string") return false;
  return ONCE_APPROVAL_NATIVE_KINDS.has(kind.trim().toLowerCase());
}

function isRejectionOptionKind(kind: unknown): boolean {
  if (typeof kind !== "string") return false;
  return REJECTION_NATIVE_KINDS.has(kind.trim().toLowerCase());
}

function createCancelledDecisionPayload(): {
  nativeAction: "cancelled";
  payload: { outcome: { outcome: "cancelled" } };
} {
  return {
    nativeAction: "cancelled",
    payload: { outcome: { outcome: "cancelled" } },
  };
}

/**
 * Resolve a CoreDecision into a safe ACP native option payload.
 *
 * Security invariants:
 * - On `"deny"`: NEVER select an optionId that appears on ANY approval option
 *   (even if duplicated on a reject option). Emit ACP `cancelled` if no unambiguous
 *   safe rejection option exists.
 * - On `"allow_once"`: NEVER escalate to a persistent (`allow_always`/`allow_scope`)
 *   option. If `rawOptions` is an array and contains no unambiguous `allow_once`
 *   option (including `[]`), emit ACP `cancelled`.
 */
function resolveNativeDecisionPayload(
  rawOptions: unknown,
  decision: CoreDecision,
  fallback: { allowOnce: string; allowScope: string; deny: string },
): { nativeAction: string; payload: { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } } } {
  const hasExplicitOptionsArray = Array.isArray(rawOptions);
  const options = hasExplicitOptionsArray
    ? rawOptions.map((item) => asRecord(item)).filter((rec) => typeof rec.optionId === "string" && rec.optionId.length > 0)
    : [];

  const approvalIds = new Set(
    options.filter((opt) => isApprovalOptionKind(opt.kind)).map((opt) => opt.optionId as string),
  );
  const persistentApprovalIds = new Set(
    options.filter((opt) => isPersistentApprovalOptionKind(opt.kind)).map((opt) => opt.optionId as string),
  );
  const rejectionIds = new Set(
    options.filter((opt) => isRejectionOptionKind(opt.kind)).map((opt) => opt.optionId as string),
  );

  if (decision === "deny") {
    const safeRejectOptions = options.filter(
      (opt) =>
        isRejectionOptionKind(opt.kind)
        && !isApprovalOptionKind(opt.kind)
        && !approvalIds.has(opt.optionId as string),
    );
    const preferredReject =
      safeRejectOptions.find((opt) => {
        const k = String(opt.kind).toLowerCase();
        return k === "reject_once" || k === "reject-once" || k === "deny";
      }) ?? safeRejectOptions[0];

    if (preferredReject) {
      const optionId = preferredReject.optionId as string;
      return {
        nativeAction: optionId,
        payload: { outcome: { outcome: "selected", optionId } },
      };
    }

    if (hasExplicitOptionsArray) {
      return createCancelledDecisionPayload();
    }

    if (isApprovalOptionKind(fallback.deny)) {
      return createCancelledDecisionPayload();
    }

    return {
      nativeAction: fallback.deny,
      payload: { outcome: { outcome: "selected", optionId: fallback.deny } },
    };
  }

  if (decision === "allow_once") {
    if (hasExplicitOptionsArray) {
      const safeOnce = options.find((opt) => {
        const optId = opt.optionId as string;
        return (
          isOnceApprovalOptionKind(opt.kind)
          && !persistentApprovalIds.has(optId)
          && !rejectionIds.has(optId)
        );
      });
      if (!safeOnce) {
        return createCancelledDecisionPayload();
      }
      const optionId = safeOnce.optionId as string;
      return {
        nativeAction: optionId,
        payload: { outcome: { outcome: "selected", optionId } },
      };
    }

    if (isPersistentApprovalOptionKind(fallback.allowOnce) || isRejectionOptionKind(fallback.allowOnce)) {
      return createCancelledDecisionPayload();
    }
    return {
      nativeAction: fallback.allowOnce,
      payload: { outcome: { outcome: "selected", optionId: fallback.allowOnce } },
    };
  }

  // decision === "allow_scope"
  if (hasExplicitOptionsArray) {
    const safeScope = options.find((opt) => {
      const optId = opt.optionId as string;
      return isPersistentApprovalOptionKind(opt.kind) && !rejectionIds.has(optId);
    });
    if (!safeScope) {
      return createCancelledDecisionPayload();
    }
    const optionId = safeScope.optionId as string;
    return {
      nativeAction: optionId,
      payload: { outcome: { outcome: "selected", optionId } },
    };
  }

  if (isRejectionOptionKind(fallback.allowScope)) {
    return createCancelledDecisionPayload();
  }
  return {
    nativeAction: fallback.allowScope,
    payload: { outcome: { outcome: "selected", optionId: fallback.allowScope } },
  };
}

function extractTextFromPromptResult(result: unknown, streamedChunks: string[]): string {
  if (streamedChunks.length > 0) {
    return streamedChunks.join("");
  }
  const rec = asRecord(result);
  if (typeof rec.output === "string") return rec.output;
  if (typeof rec.text === "string") return rec.text;
  return "";
}

function mapStopReasonToTurnStatus(
  rawResult: unknown,
  successStatus: "completed" | "steered",
): DriveTurnResult["status"] {
  if (rawResult === null || typeof rawResult !== "object" || Array.isArray(rawResult)) {
    return "failed";
  }
  const record = rawResult as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, "stopReason")) {
    return successStatus;
  }
  if (record.stopReason === "end_turn") {
    return successStatus;
  }
  if (record.stopReason === "cancelled") {
    return "interrupted";
  }
  return "failed";
}

/**
 * Create one data-driven HarnessAdapter directly from a validated JSON manifest.
 *
 * Contains zero harness-specific code branches: any ACP stdio harness or
 * JSONL-observing harness is driven purely by its manifest fields.
 */
export function createConfigDrivenAcpAdapter(rawManifest: unknown): HarnessAdapter {
  const manifest = parseAcpHarnessManifest(rawManifest);
  if (manifest.permissionMode !== "interactive" && manifest.permissionMode !== "safe_reject") {
    throw new AutoApproveForbiddenError(manifest.id, `permissionMode="${String(manifest.permissionMode)}" is forbidden`);
  }

  const decideSpec = manifest.decide ?? DecideManifestSchema.parse({});
  const decisionResponders = new Set<DecisionResponder>();
  const sessions = new Map<string, ActiveAcpSession>();
  const startingSessions = new Set<string>();
  let localSessionCounter = 0;

  const observePort = manifest.observe
    ? createJsonlObservePort({
        adapterId: manifest.id,
        allowedRoots: manifest.observe.allowedRoots,
        extensions: manifest.observe.extensions,
        typeFields: manifest.observe.typeFields,
        timestampFields: manifest.observe.timestampFields,
        summaryFields: manifest.observe.summaryFields,
        modelFields: manifest.observe.modelFields,
        usageFields: manifest.observe.usageFields,
        kindMap: manifest.observe.kindMap as Record<string, ObservedEventKind> | undefined,
      })
    : undefined;

  const decidePort: HarnessDecidePort = {
    translatePrompt(nativePrompt: unknown): CoreDecisionRequest {
      const rec = asRecord(nativePrompt);
      const toolCall = asRecord(rec.toolCall);
      const requestId =
        (typeof rec.requestId === "string" && rec.requestId)
        || (typeof rec.id === "string" || typeof rec.id === "number" ? String(rec.id) : `req-${Date.now()}`);
      const sessionId =
        (typeof rec.sessionId === "string" && rec.sessionId)
        || "unknown-session";
      const title =
        (typeof toolCall.title === "string" && toolCall.title)
        || (typeof rec.title === "string" && rec.title)
        || "Permission request";
      const summary =
        (typeof rec.summary === "string" && rec.summary)
        || (typeof rec.description === "string" && rec.description)
        || title;
      const toolName =
        (typeof toolCall.kind === "string" && toolCall.kind)
        || (typeof rec.toolName === "string" && rec.toolName)
        || undefined;
      const hasExplicitOptions = Array.isArray(rec.options);
      const optionRecords = hasExplicitOptions
        ? (rec.options as unknown[]).map((o) => asRecord(o)).filter((o) => typeof o.optionId === "string" && o.optionId.length > 0)
        : [];
      const persistentIds = new Set(
        optionRecords.filter((o) => isPersistentApprovalOptionKind(o.kind)).map((o) => o.optionId as string),
      );
      const rejectIds = new Set(
        optionRecords.filter((o) => isRejectionOptionKind(o.kind)).map((o) => o.optionId as string),
      );
      const hasOnceOption =
        !hasExplicitOptions
        || optionRecords.some(
          (o) =>
            isOnceApprovalOptionKind(o.kind)
            && !persistentIds.has(o.optionId as string)
            && !rejectIds.has(o.optionId as string),
        );
      const hasScopeOption =
        !hasExplicitOptions
        || optionRecords.some(
          (o) => isPersistentApprovalOptionKind(o.kind) && !rejectIds.has(o.optionId as string),
        );
      const allowedDecisions: CoreDecision[] = [
        ...(hasOnceOption ? (["allow_once"] as const) : []),
        ...(hasScopeOption ? (["allow_scope"] as const) : []),
        "deny",
      ];

      return {
        requestId,
        adapterId: manifest.id,
        sessionId,
        title,
        summary,
        ...(toolName ? { toolName } : {}),
        allowedDecisions,
        nativeLabels: {
          allow_once: decideSpec.allowOnceLabel,
          allow_scope: decideSpec.allowScopeLabel,
          deny: decideSpec.denyLabel,
        },
        raw: nativePrompt,
      };
    },

    applyDecision(
      request: CoreDecisionRequest,
      decision: CoreDecision,
    ): NativeDecisionOutcome {
      const nativeOptions = asRecord(request.raw).options;
      const resolved = resolveNativeDecisionPayload(nativeOptions, decision, {
        allowOnce: decideSpec.allowOnceOptionId,
        allowScope: decideSpec.allowScopeOptionId,
        deny: decideSpec.denyOptionId,
      });
      return {
        requestId: request.requestId,
        decision,
        nativeAction: resolved.nativeAction,
        payload: resolved.payload,
      };
    },

    onDecisionRequest(responder: DecisionResponder): () => void {
      decisionResponders.add(responder);
      return () => {
        decisionResponders.delete(responder);
      };
    },
  };

  function rejectPendingRpcs(session: ActiveAcpSession, reason: Error): void {
    for (const pending of session.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    session.pending.clear();
  }

  function cleanupSession(
    session: ActiveAcpSession,
    opts: { waitForExit: boolean; graceMs?: number; reason?: string } = { waitForExit: true },
  ): Promise<void> {
    if (session.cleanupPromise) {
      return session.cleanupPromise;
    }
    session.closed = true;
    session.activeTurn = null;
    if (sessions.get(session.sessionId) === session) {
      sessions.delete(session.sessionId);
    }
    rejectPendingRpcs(
      session,
      new Error(opts.reason ?? `ACP session "${session.sessionId}" closed`),
    );

    const run = async (): Promise<void> => {
      try {
        session.decoder.end();
      } catch {
        // ignore decoder flush errors
      }
      try {
        session.child.stdout.destroy();
      } catch {
        // ignore stdout destroy errors
      }
      try {
        session.child.stderr.destroy();
      } catch {
        // ignore stderr destroy errors
      }
      if (!session.exited) {
        try {
          if (!session.child.stdin.destroyed) {
            session.child.stdin.end();
          }
        } catch {
          // ignore stdin close errors
        }
        try {
          session.child.kill("SIGTERM");
        } catch {
          // ignore kill errors
        }
        // Always schedule SIGTERM -> grace -> SIGKILL escalation so a SIGTERM-ignoring
        // child is killed cleanly even on background teardowns (e.g. oversized frame).
        const graceMs = opts.graceMs ?? DEFAULT_STOP_GRACE_MS;
        const killTimer = setTimeout(() => {
          if (!session.exited) {
            try {
              session.child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, graceMs);
        killTimer.unref?.();
        void session.exitPromise.then(() => {
          clearTimeout(killTimer);
        });
      }
      if (opts.waitForExit && !session.exited) {
        await session.exitPromise;
      }
    };

    session.cleanupPromise = run();
    return session.cleanupPromise;
  }

  function sendJsonRpc(session: ActiveAcpSession, payload: Record<string, unknown>): void {
    if (session.closed || session.exited || session.child.stdin.destroyed || !session.child.stdin.writable) {
      throw new Error(`ACP session "${session.sessionId}" stdin is closed`);
    }
    session.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  }

  function callRpc(
    session: ActiveAcpSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = manifest.requestTimeoutMs,
  ): Promise<unknown> {
    const id = session.nextRpcId;
    session.nextRpcId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(new Error(`ACP RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      session.pending.set(id, { resolve, reject, timer });
      try {
        sendJsonRpc(session, { id, method, params });
      } catch (error) {
        clearTimeout(timer);
        session.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async function handleIncomingRequest(session: ActiveAcpSession, msg: JsonRpcMessage): Promise<void> {
    if (msg.method === "session/request_permission") {
      const params = asRecord(msg.params);
      const incomingSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
      if (!incomingSessionId || !session.nativeSessionId || incomingSessionId !== session.nativeSessionId) {
        // Strictly bind permission requests to this session's nativeSessionId;
        // fail closed to cancelled without invoking any DecisionResponder.
        if (msg.id !== undefined && !session.closed) {
          try {
            sendJsonRpc(session, { id: msg.id, result: createCancelledDecisionPayload().payload });
          } catch {
            // session may have closed
          }
        }
        return;
      }
      const nativePrompt = {
        ...params,
        id: msg.id,
        sessionId: incomingSessionId,
      };
      const request = decidePort.translatePrompt(nativePrompt);
      // Invariant: NEVER auto-approve. In safe_reject mode or when no responder
      // is registered, fail closed to "deny".
      let chosen: CoreDecision = "deny";
      if (manifest.permissionMode !== "safe_reject" && decisionResponders.size > 0) {
        const responder = decisionResponders.values().next().value;
        if (responder) {
          try {
            const candidate = await responder(request);
            if (
              (candidate === "allow_once" || candidate === "allow_scope" || candidate === "deny")
              && request.allowedDecisions.includes(candidate)
            ) {
              chosen = candidate;
            }
          } catch {
            chosen = "deny";
          }
        }
      }
      const outcome = await decidePort.applyDecision(request, chosen);
      let wirePayload = outcome.payload;
      try {
        assertOutcomeHonorsDecision(manifest.id, request, chosen, outcome);
      } catch {
        // Fail closed to a fresh ACP cancelled payload if the outcome ever contradicts the decision.
        wirePayload = createCancelledDecisionPayload().payload;
      }
      if (msg.id !== undefined && !session.closed) {
        try {
          sendJsonRpc(session, { id: msg.id, result: wirePayload });
        } catch {
          // session may have closed while awaiting responder
        }
      }
      return;
    }

    if (msg.id !== undefined && !session.closed) {
      try {
        sendJsonRpc(session, {
          id: msg.id,
          error: { code: -32601, message: `Unsupported client RPC method: ${msg.method ?? "<unknown>"}` },
        });
      } catch {
        // ignore if closed
      }
    }
  }

  function handleIncomingLine(session: ActiveAcpSession, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    // Guard against JSON primitives, arrays, and null frames (B5).
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    try {
      const msg = parsed as JsonRpcMessage;

      // Response to an outgoing RPC call (strict numeric ID match — no string coercion).
      if (msg.id !== undefined && msg.method === undefined) {
        if (typeof msg.id !== "number" || !Number.isSafeInteger(msg.id)) {
          return;
        }
        const pending = session.pending.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          session.pending.delete(msg.id);
          const hasError = Object.prototype.hasOwnProperty.call(msg, "error") && msg.error !== undefined;
          const hasResult = Object.prototype.hasOwnProperty.call(msg, "result");
          if (hasError) {
            const errObj =
              msg.error && typeof msg.error === "object" && !Array.isArray(msg.error)
                ? (msg.error as Record<string, unknown>)
                : null;
            const errCode = typeof errObj?.code === "number" && Number.isFinite(errObj.code) ? errObj.code : -1;
            const errMsg =
              typeof errObj?.message === "string" && errObj.message.length > 0
                ? errObj.message
                : `ACP RPC error (${errCode})`;
            pending.reject(new Error(errMsg));
          } else if (hasResult) {
            pending.resolve(msg.result);
          } else {
            pending.reject(new Error("Malformed ACP JSON-RPC response: missing result or error"));
          }
        }
        return;
      }

      // Server -> client request (e.g. session/request_permission).
      if (typeof msg.method === "string" && msg.id !== undefined) {
        void handleIncomingRequest(session, msg);
        return;
      }

      // Server -> client notification: strictly require matching sessionId!
      if (msg.method === "session/update") {
        const params = asRecord(msg.params);
        if (
          typeof params.sessionId !== "string"
          || params.sessionId.length === 0
          || !session.nativeSessionId
          || params.sessionId !== session.nativeSessionId
        ) {
          return;
        }
        const update = asRecord(params.update);
        if (update.sessionUpdate === "agent_message_chunk" && session.activeTurn) {
          const content = asRecord(update.content);
          if (typeof content.text === "string") {
            session.activeTurn.chunks.push(content.text);
          }
        }
      }
    } catch {
      // Never allow a hostile child JSON-RPC frame to throw uncaught into the host event loop.
    }
  }

  async function spawnAcpSession(
    cwd: string,
    sessionId: string,
    extraEnv?: Readonly<Record<string, string>>,
    resumeNativeSessionId?: string,
    model?: string,
  ): Promise<ActiveAcpSession> {
    if (!manifest.binary) {
      throw new Error(`Harness "${manifest.id}" manifest has no binary configured for ACP drive`);
    }
    if (sessions.has(sessionId) || startingSessions.has(sessionId)) {
      throw new Error(`ACP session "${sessionId}" is already active for harness "${manifest.id}"`);
    }
    startingSessions.add(sessionId);

    let session: ActiveAcpSession | null = null;
    try {
      const child = spawn(manifest.binary, [...manifest.args], {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(manifest.env ?? {}),
          ...(extraEnv ?? {}),
        },
      }) as ChildProcessWithoutNullStreams;

      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });

      const createdSession: ActiveAcpSession = {
        sessionId,
        // Never pre-populate before session/new or session/load completes and validates.
        nativeSessionId: null,
        cwd,
        model,
        child,
        decoder: new StringDecoder("utf8"),
        exitPromise,
        exited: false,
        nextRpcId: 1,
        pending: new Map(),
        buffer: "",
        stderrTail: "",
        activeTurn: null,
        closed: false,
        cleanupPromise: null,
      };
      session = createdSession;

      // Swallow EPIPE/broken-pipe errors on stdin during shutdown/unexpected exit.
      child.stdin.on("error", () => undefined);

      // Drain stderr into a bounded ring buffer so noisy harnesses cannot stall on full pipes.
      child.stderr.on("data", (chunk: Buffer) => {
        const next = createdSession.stderrTail + chunk.toString("utf8");
        createdSession.stderrTail =
          next.length > MAX_STDERR_RING_BYTES ? next.slice(next.length - MAX_STDERR_RING_BYTES) : next;
      });

      child.stdout.on("data", (chunk: Buffer) => {
        if (createdSession.closed) return;
        createdSession.buffer += createdSession.decoder.write(chunk);
        let idx = createdSession.buffer.indexOf("\n");
        while (idx !== -1) {
          const line = createdSession.buffer.slice(0, idx);
          createdSession.buffer = createdSession.buffer.slice(idx + 1);
          if (Buffer.byteLength(line, "utf8") > MAX_ACP_LINE_BYTES) {
            void cleanupSession(createdSession, {
              waitForExit: false,
              reason: `ACP frame exceeded ${MAX_ACP_LINE_BYTES} byte limit`,
            });
            return;
          }
          handleIncomingLine(createdSession, line);
          idx = createdSession.buffer.indexOf("\n");
        }
        if (Buffer.byteLength(createdSession.buffer, "utf8") > MAX_ACP_LINE_BYTES) {
          void cleanupSession(createdSession, {
            waitForExit: false,
            reason: `ACP line buffer exceeded ${MAX_ACP_LINE_BYTES} byte limit without newline`,
          });
        }
      });

      child.on("error", (error) => {
        createdSession.exited = true;
        resolveExit();
        void cleanupSession(createdSession, {
          waitForExit: false,
          reason: `ACP process error for "${manifest.id}": ${error.message}`,
        });
      });

      const markSessionDead = (code: number | null, signal: NodeJS.Signals | null) => {
        createdSession.exited = true;
        resolveExit();
        if (sessions.get(createdSession.sessionId) === createdSession) {
          sessions.delete(createdSession.sessionId);
        }
        createdSession.closed = true;
        createdSession.activeTurn = null;
        try {
          createdSession.child.stdout.destroy();
        } catch {
          // ignore
        }
        try {
          createdSession.child.stderr.destroy();
        } catch {
          // ignore
        }
        rejectPendingRpcs(
          createdSession,
          new Error(
            `ACP process for "${manifest.id}" exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
          ),
        );
      };

      // Handle child exit immediately even if a grandchild keeps inherited stdout/stderr pipes open.
      child.once("exit", (code, signal) => {
        markSessionDead(code, signal);
      });

      child.on("close", (code, signal) => {
        // Flush any trailing complete line decoded before EOF only if the child hasn't already been torn down.
        const tail = createdSession.buffer + createdSession.decoder.end();
        createdSession.buffer = "";
        if (!createdSession.closed && !createdSession.exited && tail.trim().length > 0 && Buffer.byteLength(tail, "utf8") <= MAX_ACP_LINE_BYTES) {
          handleIncomingLine(createdSession, tail);
        }
        markSessionDead(code, signal);
      });

      const rawInit = await callRpc(createdSession, "initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: "openscout", version: "1.0.0" },
      });
      if (rawInit === null || typeof rawInit !== "object" || Array.isArray(rawInit)) {
        throw new Error(`ACP initialize returned non-object result for harness "${manifest.id}"`);
      }
      const initRecord = rawInit as Record<string, unknown>;
      if (initRecord.protocolVersion !== ACP_PROTOCOL_VERSION) {
        const reported =
          typeof initRecord.protocolVersion === "number" || typeof initRecord.protocolVersion === "string"
            ? `${JSON.stringify(initRecord.protocolVersion)} (${typeof initRecord.protocolVersion})`
            : typeof initRecord.protocolVersion;
        throw new Error(
          `ACP protocol version ${reported} is not supported for harness "${manifest.id}" (expected ${ACP_PROTOCOL_VERSION})`,
        );
      }

      if (resumeNativeSessionId !== undefined) {
        const rawLoaded = await callRpc(createdSession, "session/load", {
          sessionId: resumeNativeSessionId,
          cwd,
          mcpServers: [],
        });
        if (rawLoaded === null || typeof rawLoaded !== "object" || Array.isArray(rawLoaded)) {
          throw new Error(
            `ACP session/load returned non-object result for harness "${manifest.id}"`,
          );
        }
        const loaded = rawLoaded as Record<string, unknown>;
        if (Object.prototype.hasOwnProperty.call(loaded, "sessionId")) {
          const rawLoadedId = loaded.sessionId;
          if (typeof rawLoadedId !== "string" || rawLoadedId.trim() !== resumeNativeSessionId) {
            throw new Error(
              `ACP session/load invalid or mismatched sessionId for harness "${manifest.id}": requested "${resumeNativeSessionId}"`,
            );
          }
        }
        createdSession.nativeSessionId = resumeNativeSessionId;
      } else {
        const created = asRecord(
          await callRpc(createdSession, "session/new", {
            cwd,
            mcpServers: [],
            ...(model ? { model } : {}),
          }),
        );
        const createdId = typeof created.sessionId === "string" ? created.sessionId.trim() : "";
        if (!createdId) {
          throw new Error(
            `ACP session/new for harness "${manifest.id}" did not return a provider-native sessionId`,
          );
        }
        createdSession.nativeSessionId = createdId;
      }

      if (
        createdSession.closed
        || createdSession.exited
        || createdSession.child.exitCode !== null
        || createdSession.child.signalCode !== null
      ) {
        throw new Error(
          `ACP process for harness "${manifest.id}" exited during session initialization`,
        );
      }

      sessions.set(sessionId, createdSession);
      return createdSession;
    } catch (error) {
      if (session) {
        await cleanupSession(session, {
          waitForExit: true,
          graceMs: 250,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      throw error;
    } finally {
      startingSessions.delete(sessionId);
    }
  }

  const drivePort: HarnessDrivePort | undefined =
    manifest.transport === "acp-stdio" && manifest.binary
      ? {
          async start(input: DriveStartInput): Promise<DriveSessionHandle> {
            localSessionCounter += 1;
            const sessionId = input.sessionId?.trim() || `${manifest.id}-session-${localSessionCounter}`;
            const session = await spawnAcpSession(input.cwd, sessionId, input.env, undefined, input.model);
            return {
              sessionId: session.sessionId,
              nativeSessionId: session.nativeSessionId!,
              cwd: session.cwd,
              ...(session.model ? { model: session.model } : {}),
            };
          },

          async resume(input: DriveResumeInput): Promise<DriveSessionHandle> {
            const requestedNativeId = typeof input.nativeSessionId === "string" ? input.nativeSessionId.trim() : "";
            if (!requestedNativeId) {
              throw new Error(`ACP resume for harness "${manifest.id}" requires a non-empty nativeSessionId`);
            }
            localSessionCounter += 1;
            const sessionId = input.sessionId?.trim() || `${manifest.id}-session-${localSessionCounter}`;
            const session = await spawnAcpSession(
              input.cwd,
              sessionId,
              input.env,
              requestedNativeId,
              input.model,
            );
            return {
              sessionId: session.sessionId,
              nativeSessionId: session.nativeSessionId!,
              cwd: session.cwd,
              ...(session.model ? { model: session.model } : {}),
            };
          },

          async send(sessionId: string, input: DriveMessageInput): Promise<DriveTurnResult> {
            const session = sessions.get(sessionId);
            if (!session || session.closed || !session.nativeSessionId) {
              throw new Error(`No active ACP session "${sessionId}" for harness "${manifest.id}"`);
            }
            if (session.activeTurn) {
              throw new Error(`ACP session "${sessionId}" already has an in-flight turn`);
            }
            const turnState = { chunks: [] as string[] };
            session.activeTurn = turnState;
            try {
              const result = await callRpc(
                session,
                "session/prompt",
                {
                  sessionId: session.nativeSessionId,
                  prompt: [{ type: "text", text: input.prompt }],
                },
                input.timeoutMs ?? manifest.requestTimeoutMs,
              );
              const stopReason = asRecord(result).stopReason;
              return {
                sessionId: session.sessionId,
                nativeSessionId: session.nativeSessionId,
                output: extractTextFromPromptResult(result, turnState.chunks),
                status: mapStopReasonToTurnStatus(result, "completed"),
                ...(session.model ? { model: session.model } : {}),
                ...(typeof stopReason === "string" ? { metadata: { stopReason } } : {}),
              };
            } catch (error) {
              if (session.activeTurn === turnState) {
                session.activeTurn = null;
              }
              if (error instanceof Error && /timed out/i.test(error.message)) {
                // Send session/cancel and invalidate/tear down the timed-out session so late
                // chunks from the timed-out turn can never contaminate a subsequent prompt.
                try {
                  sendJsonRpc(session, {
                    method: "session/cancel",
                    params: { sessionId: session.nativeSessionId },
                  });
                } catch {
                  // ignore if stdin closed
                }
                await cleanupSession(session, {
                  waitForExit: true,
                  graceMs: 250,
                  reason: error.message,
                });
              }
              throw error;
            } finally {
              if (session.activeTurn === turnState) {
                session.activeTurn = null;
              }
            }
          },

          async steer(sessionId: string, input: DriveSteerInput): Promise<DriveTurnResult> {
            const session = sessions.get(sessionId);
            if (!session || session.closed || !session.nativeSessionId) {
              throw new Error(`No active ACP session "${sessionId}" for harness "${manifest.id}"`);
            }
            if (session.activeTurn) {
              throw new Error(`ACP session "${sessionId}" already has an in-flight turn`);
            }
            const turnState = { chunks: [] as string[] };
            session.activeTurn = turnState;
            try {
              const result = await callRpc(session, "session/prompt", {
                sessionId: session.nativeSessionId,
                prompt: [{ type: "text", text: input.instruction }],
                steer: true,
              });
              const stopReason = asRecord(result).stopReason;
              return {
                sessionId: session.sessionId,
                nativeSessionId: session.nativeSessionId,
                output: extractTextFromPromptResult(result, turnState.chunks),
                status: mapStopReasonToTurnStatus(result, "steered"),
                ...(session.model ? { model: session.model } : {}),
                ...(typeof stopReason === "string" ? { metadata: { stopReason } } : {}),
              };
            } catch (error) {
              if (session.activeTurn === turnState) {
                session.activeTurn = null;
              }
              if (error instanceof Error && /timed out/i.test(error.message)) {
                try {
                  sendJsonRpc(session, {
                    method: "session/cancel",
                    params: { sessionId: session.nativeSessionId },
                  });
                } catch {
                  // ignore
                }
                await cleanupSession(session, {
                  waitForExit: true,
                  graceMs: 250,
                  reason: error.message,
                });
              }
              throw error;
            } finally {
              if (session.activeTurn === turnState) {
                session.activeTurn = null;
              }
            }
          },

          async interrupt(sessionId: string): Promise<void> {
            const session = sessions.get(sessionId);
            if (!session || session.closed || !session.nativeSessionId) return;
            sendJsonRpc(session, {
              method: "session/cancel",
              params: { sessionId: session.nativeSessionId },
            });
          },

          async stop(sessionId: string): Promise<void> {
            const session = sessions.get(sessionId);
            if (!session) return;
            await cleanupSession(session, {
              waitForExit: true,
              graceMs: DEFAULT_STOP_GRACE_MS,
              reason: `ACP session "${sessionId}" stopped`,
            });
          },
        }
      : undefined;

  return {
    id: manifest.id,
    config: {
      schemaVersion: manifest.schemaVersion,
      transport: manifest.transport,
      permissionMode: manifest.permissionMode,
      args: [...manifest.args],
    },
    async describe(): Promise<HarnessDescription> {
      let version: string | null = null;
      let available = manifest.transport === "observe-only";
      let detail: string | undefined;

      if (manifest.binary && manifest.versionProbe) {
        const probe = await runAsyncProbe(
          manifest.binary,
          manifest.versionProbe.args,
          manifest.versionProbe.timeoutMs,
          manifest.env,
        );
        available = probe.ok;
        if (probe.ok) {
          const text = probe.stdout.trim() || probe.stderr.trim();
          if (manifest.versionProbe.pattern) {
            const match = new RegExp(manifest.versionProbe.pattern, "u").exec(text);
            version = match?.[1] ?? match?.[0] ?? (text.split(/\r?\n/u)[0] || null);
          } else {
            version = text.split(/\r?\n/u)[0] || null;
          }
        } else {
          detail = probe.stderr.trim() || `probe exited with code ${String(probe.exitCode)}`;
        }
      } else if (manifest.binary) {
        available = true;
      }

      let models: HarnessModelInfo[] = [...manifest.models];
      if (manifest.binary && manifest.modelProbe) {
        const modelProbe = await runAsyncProbe(
          manifest.binary,
          manifest.modelProbe.args,
          manifest.modelProbe.timeoutMs,
          manifest.env,
        );
        if (modelProbe.ok) {
          const probed = parseModelsFromProbe(modelProbe.stdout, manifest.modelProbe.format);
          if (probed.length > 0) models = probed;
        }
      }

      return {
        id: manifest.id,
        displayName: manifest.displayName,
        version,
        transport: manifest.transport,
        capabilities: defaultCapabilitiesForManifest(manifest),
        models,
        available,
        ...(detail ? { detail } : {}),
      };
    },
    ...(observePort ? { observe: observePort, resolveRawRef: observePort.resolveRawRef.bind(observePort) } : {}),
    ...(drivePort ? { drive: drivePort } : {}),
    decide: decidePort,
  };
}
