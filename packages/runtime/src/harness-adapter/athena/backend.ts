/**
 * Athena Synthetic Harness + Model (`harness: "athena"`, models: `athena-opus`,
 * `athena-1`) plugging directly into OpenScout's 3-port `HarnessAdapter` seam
 * (`describe` + `observe` + `drive` + `decide`) with ZERO core edits.
 *
 * Features:
 * - Zero external LLM calls, zero network
 * - Tunable streaming pacing (`paceMs = 0` for 1000x full-throttle stress,
 *   `paceMs = 40` for 1x realistic interactive UX streaming)
 * - Real JSONL transcripts on disk observed via `createJsonlObservePort`
 *   with verified SHA-256 `rawRef` pointers & `stale` detection on tampering
 * - Permission prompts routed strictly through `HarnessDecidePort` (never auto-approved)
 * - Mid-turn `steer()` and `interrupt()` handling
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampSummaryBytes } from "../drift-meter.js";
import { createJsonlObservePort } from "../jsonl-observer.js";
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
  HarnessObservePort,
  NativeDecisionOutcome,
  ObservedEventKind,
  ObservedUsage,
} from "../types.js";
import {
  generateAthenaTurnPlan,
  isAthenaSimProfileName,
  type AthenaSimProfileName,
  type AthenaToolName,
} from "./sim-profiles.js";

export const ATHENA_ADAPTER_ID = "athena" as const;

export const ATHENA_MODELS: readonly HarnessModelInfo[] = [
  {
    id: "athena-opus",
    label: "Athena Opus (Synthetic)",
    contextWindow: 1_000_000,
    default: true,
    metadata: { synthetic: true, tier: "reasoning", streaming: true },
  },
  {
    id: "athena-1",
    label: "Athena 1 (Fast Synthetic)",
    contextWindow: 200_000,
    default: false,
    metadata: { synthetic: true, tier: "fast", streaming: true },
  },
];

export const ATHENA_CAPABILITIES: readonly HarnessCapability[] = [
  "observe.tail",
  "observe.replay",
  "drive.start",
  "drive.resume",
  "drive.send",
  "drive.steer",
  "drive.interrupt",
  "drive.stop",
  "resume.exact",
  "decide.permission",
];

export const ATHENA_KIND_MAP: Readonly<Record<string, ObservedEventKind>> = {
  session_meta: "system",
  user_message: "user",
  thinking_delta: "system",
  tool_call: "tool",
  tool_result: "tool-result",
  permission_request: "decision",
  permission_decision: "decision",
  assistant_delta: "assistant",
  assistant_message: "assistant",
  turn_steered: "system",
  turn_interrupted: "system",
  turn_completed: "system",
};

export const ATHENA_NATIVE_DECISION_ACTIONS: Readonly<Record<CoreDecision, string>> = {
  allow_once: "athena.permit_once",
  allow_scope: "athena.permit_scope",
  deny: "athena.reject",
};

export interface AthenaStreamEvent {
  readonly type:
    | "session_meta"
    | "user_message"
    | "thinking_delta"
    | "tool_call"
    | "permission_request"
    | "permission_decision"
    | "tool_result"
    | "assistant_delta"
    | "assistant_message"
    | "turn_steered"
    | "turn_interrupted"
    | "turn_completed";
  readonly ts: number;
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly model: string;
  readonly turnIndex: number;
  readonly summary: string;
  readonly text?: string;
  readonly toolName?: AthenaToolName;
  readonly callId?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  readonly outputBytes?: number;
  readonly requestId?: string;
  readonly decision?: CoreDecision;
  readonly usage?: ObservedUsage;
  readonly latencyMs?: number;
  readonly status?: DriveTurnResult["status"];
}

export interface AthenaNativePermissionPrompt {
  readonly requestId: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly title: string;
  readonly summary: string;
  readonly scopeHint?: string;
}

export interface AthenaSessionSnapshot {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly cwd: string;
  readonly model: string;
  readonly profile: AthenaSimProfileName;
  readonly transcriptPath: string;
  readonly turnCount: number;
  readonly toolCallCount: number;
  readonly permissionCount: number;
  readonly stopped: boolean;
}

export interface AthenaAdapterOptions {
  /** Directory where Athena writes native `.jsonl` transcripts. */
  readonly transcriptDir?: string;
  /** Default simulation profile when not passed in metadata (default: "opus-workday"). */
  readonly defaultProfile?: AthenaSimProfileName;
  /** Default model id (default: "athena-opus"). */
  readonly defaultModel?: string;
  /**
   * Per-chunk streaming delay in milliseconds.
   * `0` = 1000x full-throttle stress mode; `40` = 1x realistic interactive UX pacing.
   */
  readonly paceMs?: number;
  /** Deterministic PRNG base seed. */
  readonly seed?: number;
  /** Optional live stream event hook (used by bench runners, CLI, and UI streaming). */
  readonly onEvent?: (event: AthenaStreamEvent) => void;
  /**
   * Optional per-step hook invoked between streaming steps (useful for deterministic
   * mid-turn steer/interrupt injection even at `paceMs = 0`).
   */
  readonly onTurnStep?: (info: {
    sessionId: string;
    turnIndex: number;
    step: string;
  }) => Promise<void> | void;
}

interface InternalAthenaSession {
  sessionId: string;
  nativeSessionId: string;
  cwd: string;
  model: string;
  profile: AthenaSimProfileName;
  transcriptPath: string;
  turnCount: number;
  toolCallCount: number;
  permissionCount: number;
  stopped: boolean;
  inFlightTurn: {
    interrupted: boolean;
    steerInstructions: string[];
  } | null;
}

function sleepPace(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractNativePrompt(nativePrompt: unknown): AthenaNativePermissionPrompt {
  if (!nativePrompt || typeof nativePrompt !== "object" || Array.isArray(nativePrompt)) {
    throw new Error("Athena permission prompt must be a JSON object");
  }
  const obj = nativePrompt as Record<string, unknown>;
  const requestId = typeof obj.requestId === "string" && obj.requestId.trim()
    ? obj.requestId.trim()
    : `athena_perm_${Date.now()}`;
  const sessionId = typeof obj.sessionId === "string" && obj.sessionId.trim()
    ? obj.sessionId.trim()
    : "unknown";
  const toolName = typeof obj.toolName === "string" && obj.toolName.trim()
    ? obj.toolName.trim()
    : "tool";
  const title = typeof obj.title === "string" && obj.title.trim()
    ? obj.title.trim()
    : `Allow ${toolName}`;
  const summary = typeof obj.summary === "string" && obj.summary.trim()
    ? obj.summary.trim()
    : title;
  const scopeHint = typeof obj.scopeHint === "string" && obj.scopeHint.trim()
    ? obj.scopeHint.trim()
    : undefined;
  return { requestId, sessionId, toolName, title, summary, scopeHint };
}

export interface AthenaAdapterHandle {
  readonly adapter: HarnessAdapter;
  readonly transcriptDir: string;
  getSession(sessionId: string): AthenaSessionSnapshot | undefined;
  listSessions(): AthenaSessionSnapshot[];
  /** Stream-level event listener registration (returns unsubscribe fn). */
  onStreamEvent(listener: (event: AthenaStreamEvent) => void): () => void;
}

/**
 * Creates a first-class Athena synthetic HarnessAdapter with real JSONL
 * transcripts, verified SHA-256 `rawRef` observation, full streaming `drive`
 * lifecycle (start/resume/send/steer/interrupt/stop), and fail-closed `decide`.
 */
export function createAthenaAdapter(options: AthenaAdapterOptions = {}): AthenaAdapterHandle {
  const transcriptDir = options.transcriptDir ?? join(tmpdir(), `openscout-athena-${process.pid}`);
  mkdirSync(transcriptDir, { recursive: true });

  const defaultProfile: AthenaSimProfileName = options.defaultProfile ?? "opus-workday";
  const defaultModel = options.defaultModel ?? "athena-opus";
  const defaultPaceMs = typeof options.paceMs === "number" && Number.isFinite(options.paceMs) && options.paceMs >= 0
    ? options.paceMs
    : 0;
  const baseSeed = options.seed ?? 0x41746865;

  const sessions = new Map<string, InternalAthenaSession>();
  const streamListeners = new Set<(event: AthenaStreamEvent) => void>();
  if (options.onEvent) {
    streamListeners.add(options.onEvent);
  }
  const decisionResponders = new Set<DecisionResponder>();
  let sessionCounter = 0;
  let permissionCounter = 0;

  function emitAndRecord(session: InternalAthenaSession, event: AthenaStreamEvent): void {
    const line = `${JSON.stringify(event)}\n`;
    appendFileSync(session.transcriptPath, line, "utf8");
    for (const listener of streamListeners) {
      listener(event);
    }
  }

  function resolveSession(sessionId: string): InternalAthenaSession {
    const session = sessions.get(sessionId);
    if (!session) {
      throw new Error(`Unknown Athena session "${sessionId}"`);
    }
    if (session.stopped) {
      throw new Error(`Athena session "${sessionId}" is already stopped`);
    }
    return session;
  }

  function toSnapshot(s: InternalAthenaSession): AthenaSessionSnapshot {
    return {
      sessionId: s.sessionId,
      nativeSessionId: s.nativeSessionId,
      cwd: s.cwd,
      model: s.model,
      profile: s.profile,
      transcriptPath: s.transcriptPath,
      turnCount: s.turnCount,
      toolCallCount: s.toolCallCount,
      permissionCount: s.permissionCount,
      stopped: s.stopped,
    };
  }

  const observePort: HarnessObservePort = createJsonlObservePort({
    adapterId: ATHENA_ADAPTER_ID,
    allowedRoots: [transcriptDir],
    extensions: [".jsonl"],
    typeFields: ["type"],
    timestampFields: ["ts"],
    summaryFields: ["summary", "text"],
    modelFields: ["model"],
    usageFields: ["usage"],
    kindMap: ATHENA_KIND_MAP,
  });

  const decidePort: HarnessDecidePort = {
    translatePrompt(nativePrompt: unknown): CoreDecisionRequest {
      const parsed = extractNativePrompt(nativePrompt);
      return {
        requestId: parsed.requestId,
        adapterId: ATHENA_ADAPTER_ID,
        sessionId: parsed.sessionId,
        title: parsed.title,
        summary: clampSummaryBytes(parsed.summary),
        toolName: parsed.toolName,
        scopeHint: parsed.scopeHint,
        allowedDecisions: ["allow_once", "allow_scope", "deny"],
        nativeLabels: {
          allow_once: "Allow Once",
          allow_scope: "Allow in Scope",
          deny: "Deny",
        },
        raw: parsed,
      };
    },
    applyDecision(request: CoreDecisionRequest, decision: CoreDecision): NativeDecisionOutcome {
      return {
        requestId: request.requestId,
        decision,
        nativeAction: ATHENA_NATIVE_DECISION_ACTIONS[decision],
        payload: {
          sessionId: request.sessionId,
          toolName: request.toolName,
          approved: decision !== "deny",
        },
      };
    },
    onDecisionRequest(responder: DecisionResponder): () => void {
      decisionResponders.add(responder);
      return () => {
        decisionResponders.delete(responder);
      };
    },
  };

  async function requestPermissionDecision(
    session: InternalAthenaSession,
    turnIndex: number,
    prompt: AthenaNativePermissionPrompt,
  ): Promise<CoreDecision> {
    const request = decidePort.translatePrompt(prompt);
    emitAndRecord(session, {
      type: "permission_request",
      ts: Date.now(),
      sessionId: session.sessionId,
      nativeSessionId: session.nativeSessionId,
      model: session.model,
      turnIndex,
      requestId: request.requestId,
      toolName: prompt.toolName as AthenaToolName,
      summary: request.summary,
    });

    // Fail closed to "deny" if no DecisionResponder is registered — NEVER auto-approve!
    let decision: CoreDecision = "deny";
    const responder = decisionResponders.values().next().value;
    if (responder) {
      try {
        const candidate = await responder(request);
        if (candidate === "allow_once" || candidate === "allow_scope" || candidate === "deny") {
          decision = candidate;
        }
      } catch {
        decision = "deny";
      }
    }

    const outcome = await decidePort.applyDecision(request, decision);
    session.permissionCount += 1;
    emitAndRecord(session, {
      type: "permission_decision",
      ts: Date.now(),
      sessionId: session.sessionId,
      nativeSessionId: session.nativeSessionId,
      model: session.model,
      turnIndex,
      requestId: request.requestId,
      decision: outcome.decision,
      summary: `${prompt.toolName}: ${outcome.decision} (${outcome.nativeAction})`,
    });
    return outcome.decision;
  }

  const drivePort: HarnessDrivePort = {
    async start(input: DriveStartInput): Promise<DriveSessionHandle> {
      sessionCounter += 1;
      const sessionId = input.sessionId?.trim() || `athena-session-${sessionCounter}`;
      const nativeSessionId = `athena-native-${sessionCounter}-${Date.now().toString(36)}`;
      const model = input.model?.trim() || defaultModel;
      const rawProfile = input.metadata?.profile;
      const profile: AthenaSimProfileName = isAthenaSimProfileName(rawProfile)
        ? rawProfile
        : defaultProfile;
      const transcriptPath = join(transcriptDir, `${nativeSessionId}.jsonl`);

      const session: InternalAthenaSession = {
        sessionId,
        nativeSessionId,
        cwd: input.cwd,
        model,
        profile,
        transcriptPath,
        turnCount: 0,
        toolCallCount: 0,
        permissionCount: 0,
        stopped: false,
        inFlightTurn: null,
      };
      sessions.set(sessionId, session);

      emitAndRecord(session, {
        type: "session_meta",
        ts: Date.now(),
        sessionId,
        nativeSessionId,
        model,
        turnIndex: 0,
        summary: `Athena session started (${model}, profile=${profile})`,
      });

      return {
        sessionId,
        nativeSessionId,
        cwd: input.cwd,
        model,
        metadata: {
          profile,
          transcriptPath,
          synthetic: true,
        },
      };
    },

    async resume(input: DriveResumeInput): Promise<DriveSessionHandle> {
      const existingByNative = [...sessions.values()].find(
        (s) => s.nativeSessionId === input.nativeSessionId,
      );
      const sessionId = input.sessionId?.trim() || existingByNative?.sessionId || `athena-resumed-${++sessionCounter}`;
      const model = input.model?.trim() || existingByNative?.model || defaultModel;
      const rawProfile = input.metadata?.profile;
      const profile: AthenaSimProfileName = isAthenaSimProfileName(rawProfile)
        ? rawProfile
        : (existingByNative?.profile ?? defaultProfile);
      const transcriptPath = existingByNative?.transcriptPath ?? join(transcriptDir, `${input.nativeSessionId}.jsonl`);

      const session: InternalAthenaSession = {
        sessionId,
        nativeSessionId: input.nativeSessionId,
        cwd: input.cwd,
        model,
        profile,
        transcriptPath,
        turnCount: existingByNative?.turnCount ?? 0,
        toolCallCount: existingByNative?.toolCallCount ?? 0,
        permissionCount: existingByNative?.permissionCount ?? 0,
        stopped: false,
        inFlightTurn: null,
      };
      sessions.set(sessionId, session);

      if (!existsSync(transcriptPath)) {
        emitAndRecord(session, {
          type: "session_meta",
          ts: Date.now(),
          sessionId,
          nativeSessionId: input.nativeSessionId,
          model,
          turnIndex: session.turnCount,
          summary: `Athena session resumed (${model}, profile=${profile})`,
        });
      }

      return {
        sessionId,
        nativeSessionId: input.nativeSessionId,
        cwd: input.cwd,
        model,
        metadata: {
          profile,
          transcriptPath,
          resumed: true,
          synthetic: true,
        },
      };
    },

    async send(sessionId: string, input: DriveMessageInput): Promise<DriveTurnResult> {
      const session = resolveSession(sessionId);
      const startedAt = performance.now();
      const turnIndex = session.turnCount;
      session.turnCount += 1;

      const meta = input.metadata ?? {};
      const profile: AthenaSimProfileName = isAthenaSimProfileName(meta.profile)
        ? meta.profile
        : session.profile;
      const paceMs = typeof meta.paceMs === "number" && Number.isFinite(meta.paceMs) && meta.paceMs >= 0
        ? meta.paceMs
        : defaultPaceMs;
      const seed = typeof meta.seed === "number" && Number.isFinite(meta.seed)
        ? Math.trunc(meta.seed)
        : (baseSeed ^ (sessionCounter * 2654435761)) >>> 0;

      const plan = generateAthenaTurnPlan(profile, {
        seed,
        turnIndex,
        prompt: input.prompt,
        forcePermission: typeof meta.forcePermission === "boolean" ? meta.forcePermission : undefined,
        forceLargeBody: typeof meta.forceLargeBody === "boolean" ? meta.forceLargeBody : undefined,
        toolCallCount: typeof meta.toolCallCount === "number" ? meta.toolCallCount : undefined,
      });

      const inFlight = { interrupted: false, steerInstructions: [] as string[] };
      session.inFlightTurn = inFlight;

      try {
        emitAndRecord(session, {
          type: "user_message",
          ts: Date.now(),
          sessionId: session.sessionId,
          nativeSessionId: session.nativeSessionId,
          model: session.model,
          turnIndex,
          text: input.prompt,
          summary: clampSummaryBytes(input.prompt),
        });

        // 1. Stream thinking / reasoning deltas
        for (let i = 0; i < plan.thinkingChunks.length; i += 1) {
          if (inFlight.interrupted) break;
          emitAndRecord(session, {
            type: "thinking_delta",
            ts: Date.now(),
            sessionId: session.sessionId,
            nativeSessionId: session.nativeSessionId,
            model: session.model,
            turnIndex,
            text: plan.thinkingChunks[i]!,
            summary: clampSummaryBytes(`thinking[${i + 1}/${plan.thinkingChunks.length}]`),
          });
          if (options.onTurnStep) {
            await options.onTurnStep({ sessionId, turnIndex, step: `thinking:${i}` });
          }
          await sleepPace(paceMs);
        }

        // 2. Execute tool calls (with mandatory permission gate when flagged)
        let deniedToolCalls = 0;
        let executedToolCalls = 0;
        for (let i = 0; i < plan.toolCalls.length; i += 1) {
          if (inFlight.interrupted) break;
          const tc = plan.toolCalls[i]!;
          emitAndRecord(session, {
            type: "tool_call",
            ts: Date.now(),
            sessionId: session.sessionId,
            nativeSessionId: session.nativeSessionId,
            model: session.model,
            turnIndex,
            toolName: tc.toolName,
            callId: tc.callId,
            input: tc.input,
            summary: clampSummaryBytes(`${tc.toolName}(${JSON.stringify(tc.input)})`),
          });
          if (options.onTurnStep) {
            await options.onTurnStep({ sessionId, turnIndex, step: `tool_call:${i}` });
          }
          if (inFlight.interrupted) break;

          let allowed = true;
          if (tc.requiresPermission) {
            permissionCounter += 1;
            const decision = await requestPermissionDecision(session, turnIndex, {
              requestId: `athena_perm_${session.sessionId}_${turnIndex}_${permissionCounter}`,
              sessionId: session.sessionId,
              toolName: tc.toolName,
              title: tc.permissionTitle ?? `Allow ${tc.toolName}`,
              summary: `Athena requested ${tc.toolName} (${tc.permissionScopeHint ?? "workspace"})`,
              scopeHint: tc.permissionScopeHint,
            });
            allowed = decision !== "deny";
          }

          if (inFlight.interrupted) break;

          session.toolCallCount += 1;
          if (!allowed) {
            deniedToolCalls += 1;
            emitAndRecord(session, {
              type: "tool_result",
              ts: Date.now(),
              sessionId: session.sessionId,
              nativeSessionId: session.nativeSessionId,
              model: session.model,
              turnIndex,
              toolName: tc.toolName,
              callId: tc.callId,
              text: `Permission denied for ${tc.toolName}`,
              outputBytes: 32,
              summary: clampSummaryBytes(`${tc.toolName}: denied`),
            });
          } else {
            executedToolCalls += 1;
            emitAndRecord(session, {
              type: "tool_result",
              ts: Date.now(),
              sessionId: session.sessionId,
              nativeSessionId: session.nativeSessionId,
              model: session.model,
              turnIndex,
              toolName: tc.toolName,
              callId: tc.callId,
              text: tc.outputText,
              outputBytes: tc.outputBytes,
              summary: clampSummaryBytes(`${tc.toolName}: ${tc.outputBytes} B`),
            });
          }
          await sleepPace(paceMs);
        }

        // 3. Handle interruption cleanly
        if (inFlight.interrupted) {
          const latencyMs = Math.round((performance.now() - startedAt) * 1000) / 1000;
          emitAndRecord(session, {
            type: "turn_interrupted",
            ts: Date.now(),
            sessionId: session.sessionId,
            nativeSessionId: session.nativeSessionId,
            model: session.model,
            turnIndex,
            status: "interrupted",
            latencyMs,
            summary: `Athena turn ${turnIndex} interrupted after ${executedToolCalls} tool call(s)`,
          });
          return {
            sessionId: session.sessionId,
            nativeSessionId: session.nativeSessionId,
            output: `[interrupted at turn ${turnIndex}]`,
            status: "interrupted",
            model: session.model,
            usage: plan.estimatedUsage,
            metadata: {
              profile,
              turnIndex,
              executedToolCalls,
              deniedToolCalls,
              latencyMs,
              transcriptPath: session.transcriptPath,
            },
          };
        }

        // 4. Stream assistant text chunks (incorporating any mid-turn steer instructions)
        const steeredNote = inFlight.steerInstructions.length > 0
          ? ` [steered: ${inFlight.steerInstructions.join(" | ")}]`
          : "";
        const finalOutput = steeredNote ? `${plan.assistantText}${steeredNote}` : plan.assistantText;

        for (let i = 0; i < plan.assistantChunks.length; i += 1) {
          if (inFlight.interrupted) break;
          emitAndRecord(session, {
            type: "assistant_delta",
            ts: Date.now(),
            sessionId: session.sessionId,
            nativeSessionId: session.nativeSessionId,
            model: session.model,
            turnIndex,
            text: plan.assistantChunks[i]!,
            summary: clampSummaryBytes(`assistant[${i + 1}/${plan.assistantChunks.length}]`),
          });
          if (options.onTurnStep) {
            await options.onTurnStep({ sessionId, turnIndex, step: `assistant:${i}` });
          }
          await sleepPace(paceMs);
        }

        if (inFlight.interrupted) {
          const latencyMs = Math.round((performance.now() - startedAt) * 1000) / 1000;
          emitAndRecord(session, {
            type: "turn_interrupted",
            ts: Date.now(),
            sessionId: session.sessionId,
            nativeSessionId: session.nativeSessionId,
            model: session.model,
            turnIndex,
            status: "interrupted",
            latencyMs,
            summary: `Athena turn ${turnIndex} interrupted during response`,
          });
          return {
            sessionId: session.sessionId,
            nativeSessionId: session.nativeSessionId,
            output: `[interrupted at turn ${turnIndex}]`,
            status: "interrupted",
            model: session.model,
            usage: plan.estimatedUsage,
            metadata: {
              profile,
              turnIndex,
              executedToolCalls,
              deniedToolCalls,
              latencyMs,
              transcriptPath: session.transcriptPath,
            },
          };
        }

        const status: DriveTurnResult["status"] =
          inFlight.steerInstructions.length > 0 ? "steered" : "completed";
        const latencyMs = Math.round((performance.now() - startedAt) * 1000) / 1000;

        emitAndRecord(session, {
          type: "assistant_message",
          ts: Date.now(),
          sessionId: session.sessionId,
          nativeSessionId: session.nativeSessionId,
          model: session.model,
          turnIndex,
          text: finalOutput,
          outputBytes: Buffer.byteLength(finalOutput, "utf8"),
          usage: plan.estimatedUsage,
          latencyMs,
          status,
          summary: clampSummaryBytes(finalOutput),
        });

        emitAndRecord(session, {
          type: "turn_completed",
          ts: Date.now(),
          sessionId: session.sessionId,
          nativeSessionId: session.nativeSessionId,
          model: session.model,
          turnIndex,
          usage: plan.estimatedUsage,
          latencyMs,
          status,
          summary: `Athena turn ${turnIndex} ${status} (${executedToolCalls} tools, ${latencyMs}ms)`,
        });

        return {
          sessionId: session.sessionId,
          nativeSessionId: session.nativeSessionId,
          output: finalOutput,
          status,
          model: session.model,
          usage: plan.estimatedUsage,
          metadata: {
            profile,
            turnIndex,
            executedToolCalls,
            deniedToolCalls,
            subagentFanout: plan.subagentFanout,
            steerInstructions: [...inFlight.steerInstructions],
            latencyMs,
            transcriptPath: session.transcriptPath,
          },
        };
      } finally {
        if (session.inFlightTurn === inFlight) {
          session.inFlightTurn = null;
        }
      }
    },

    async steer(sessionId: string, input: DriveSteerInput): Promise<DriveTurnResult | void> {
      const session = resolveSession(sessionId);
      const instruction = input.instruction.trim();
      emitAndRecord(session, {
        type: "turn_steered",
        ts: Date.now(),
        sessionId: session.sessionId,
        nativeSessionId: session.nativeSessionId,
        model: session.model,
        turnIndex: Math.max(0, session.turnCount - 1),
        text: instruction,
        summary: clampSummaryBytes(`steer: ${instruction}`),
      });
      if (session.inFlightTurn) {
        session.inFlightTurn.steerInstructions.push(instruction);
        return;
      }
      return {
        sessionId: session.sessionId,
        nativeSessionId: session.nativeSessionId,
        output: `Steered idle session: ${instruction}`,
        status: "steered",
        model: session.model,
        metadata: { transcriptPath: session.transcriptPath },
      };
    },

    async interrupt(sessionId: string): Promise<void> {
      const session = resolveSession(sessionId);
      if (session.inFlightTurn) {
        session.inFlightTurn.interrupted = true;
      }
    },

    async stop(sessionId: string): Promise<void> {
      const session = sessions.get(sessionId);
      if (!session) return;
      if (session.inFlightTurn) {
        session.inFlightTurn.interrupted = true;
      }
      session.stopped = true;
    },
  };

  const adapter: HarnessAdapter = {
    id: ATHENA_ADAPTER_ID,
    async describe(): Promise<HarnessDescription> {
      return {
        id: ATHENA_ADAPTER_ID,
        displayName: "Athena Synthetic Harness",
        version: "1.0.0",
        transport: "athena-stream",
        capabilities: ATHENA_CAPABILITIES,
        models: ATHENA_MODELS,
        available: true,
        detail: `Synthetic streaming harness (default profile: ${defaultProfile}, paceMs: ${defaultPaceMs})`,
        metadata: {
          synthetic: true,
          defaultProfile,
          paceMs: defaultPaceMs,
          transcriptDir,
        },
      };
    },
    observe: observePort,
    drive: drivePort,
    decide: decidePort,
    resolveRawRef: (ref) => observePort.resolveRawRef(ref),
    config: {
      synthetic: true,
      permissionMode: "interactive",
      defaultProfile,
    },
  };

  return {
    adapter,
    transcriptDir,
    getSession(sessionId: string) {
      const s = sessions.get(sessionId);
      return s ? toSnapshot(s) : undefined;
    },
    listSessions() {
      return [...sessions.values()].map(toSnapshot);
    },
    onStreamEvent(listener: (event: AthenaStreamEvent) => void): () => void {
      streamListeners.add(listener);
      return () => {
        streamListeners.delete(listener);
      };
    },
  };
}
