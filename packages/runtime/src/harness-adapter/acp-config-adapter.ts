import {
  spawn,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import type { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { assertNoAutoApproveConfig, AutoApproveForbiddenError } from "./guard.js";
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
  extensions: z.array(z.string().min(1)).optional(),
  typeFields: z.array(z.string().min(1)).optional(),
  timestampFields: z.array(z.string().min(1)).optional(),
  summaryFields: z.array(z.string().min(1)).optional(),
  modelFields: z.array(z.string().min(1)).optional(),
  usageFields: z.array(z.string().min(1)).optional(),
  kindMap: z.record(z.string(), ObservedEventKindSchema).optional(),
});

const DecideManifestSchema = z.object({
  allowOnceOptionId: z.string().min(1).default("allow-once"),
  allowScopeOptionId: z.string().min(1).default("allow-always"),
  denyOptionId: z.string().min(1).default("reject-once"),
  allowOnceLabel: z.string().min(1).default("Allow once"),
  allowScopeLabel: z.string().min(1).default("Allow scope"),
  denyLabel: z.string().min(1).default("Deny"),
});

/**
 * Validated JSON manifest schema for `~/.openscout/harnesses/<id>.json`.
 *
 * Notice that `permissionMode` strictly forbids `"auto_approve"` — every
 * config-driven adapter routes approvals through a core DecisionResponder.
 */
export const AcpHarnessManifestSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  id: z.string().regex(HARNESS_ID_REGEX, "Harness id must be a lowercase slug (a-z, 0-9, ., _, -)"),
  displayName: z.string().min(1),
  transport: z.enum(["acp-stdio", "observe-only"]).default("acp-stdio"),
  binary: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  permissionMode: z.string().default("interactive").superRefine((value, ctx) => {
    const normalized = value.trim().toLowerCase();
    if (normalized !== "interactive" && normalized !== "safe_reject") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `permissionMode "${value}" is forbidden; only "interactive" or "safe_reject" is permitted (no adapter may auto-approve)`,
      });
    }
  }),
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
  // Reject any forbidden auto-approve flags up front with a dedicated error type.
  assertNoAutoApproveConfig(raw, tentativeId, "manifest");
  return AcpHarnessManifestSchema.parse(raw);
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
    let settled = false;

    const finish = (result: ProbeExecutionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore kill error
      }
      finish({ ok: false, stdout, stderr: `${stderr}\nprobe timed out after ${timeoutMs}ms`.trim(), exitCode: null });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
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
  nativeSessionId: string;
  readonly cwd: string;
  model?: string;
  readonly child: ChildProcessWithoutNullStreams;
  nextRpcId: number;
  readonly pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  buffer: string;
  textChunks: string[];
  closed: boolean;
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

function extractAcpOptionId(
  options: unknown,
  decision: CoreDecision,
  fallback: { allowOnce: string; allowScope: string; deny: string },
): string {
  if (Array.isArray(options)) {
    const wantedKinds =
      decision === "allow_once"
        ? ["allow_once", "allow-once", "once"]
        : decision === "allow_scope"
          ? ["allow_always", "allow-always", "allow_scope", "always"]
          : ["reject_once", "reject-once", "deny", "reject_always"];
    for (const opt of options) {
      const rec = asRecord(opt);
      const kind = typeof rec.kind === "string" ? rec.kind.toLowerCase() : "";
      const id = typeof rec.optionId === "string" ? rec.optionId : "";
      if (id && (wantedKinds.includes(kind) || wantedKinds.includes(id.toLowerCase()))) {
        return id;
      }
    }
  }
  if (decision === "allow_once") return fallback.allowOnce;
  if (decision === "allow_scope") return fallback.allowScope;
  return fallback.deny;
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

/**
 * Create one data-driven HarnessAdapter directly from a validated JSON manifest.
 *
 * Contains zero harness-specific code branches: any ACP stdio harness or
 * JSONL-observing harness is driven purely by its manifest fields.
 */
export function createConfigDrivenAcpAdapter(rawManifest: unknown): HarnessAdapter {
  const manifest = parseAcpHarnessManifest(rawManifest);
  if (manifest.permissionMode.trim().toLowerCase() === "auto_approve") {
    throw new AutoApproveForbiddenError(manifest.id, 'permissionMode="auto_approve" is forbidden');
  }

  const decideSpec = manifest.decide ?? DecideManifestSchema.parse({});
  const decisionResponders = new Set<DecisionResponder>();
  const sessions = new Map<string, ActiveAcpSession>();
  let localSessionCounter = 0;

  const observePort = manifest.observe
    ? createJsonlObservePort({
        adapterId: manifest.id,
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
      const options = Array.isArray(rec.options) ? rec.options : [];
      const hasScopeOption =
        options.length === 0
        || options.some((opt) => {
          const kind = typeof asRecord(opt).kind === "string" ? String(asRecord(opt).kind).toLowerCase() : "";
          const id = typeof asRecord(opt).optionId === "string" ? String(asRecord(opt).optionId).toLowerCase() : "";
          return kind.includes("always") || kind.includes("scope") || id.includes("always") || id.includes("scope");
        });
      const allowedDecisions: CoreDecision[] = hasScopeOption
        ? ["allow_once", "allow_scope", "deny"]
        : ["allow_once", "deny"];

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
      const optionId = extractAcpOptionId(nativeOptions, decision, {
        allowOnce: decideSpec.allowOnceOptionId,
        allowScope: decideSpec.allowScopeOptionId,
        deny: decideSpec.denyOptionId,
      });
      return {
        requestId: request.requestId,
        decision,
        nativeAction: optionId,
        payload: {
          outcome: {
            outcome: "selected",
            optionId,
          },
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

  function sendJsonRpc(session: ActiveAcpSession, payload: Record<string, unknown>): void {
    if (session.closed || !session.child.stdin.writable) {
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
      const nativePrompt = {
        ...(msg.params ?? {}),
        id: msg.id,
        sessionId: (msg.params?.sessionId as string | undefined) ?? session.nativeSessionId,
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
      if (msg.id !== undefined && !session.closed) {
        sendJsonRpc(session, { id: msg.id, result: outcome.payload });
      }
      return;
    }

    if (msg.id !== undefined && !session.closed) {
      sendJsonRpc(session, {
        id: msg.id,
        error: { code: -32601, message: `Unsupported client RPC method: ${msg.method ?? "<unknown>"}` },
      });
    }
  }

  function handleIncomingLine(session: ActiveAcpSession, line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }

    // Response to an outgoing RPC call.
    if (msg.id !== undefined && msg.method === undefined) {
      const numericId = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = session.pending.get(numericId);
      if (pending) {
        clearTimeout(pending.timer);
        session.pending.delete(numericId);
        if (msg.error) {
          pending.reject(new Error(msg.error.message ?? `ACP RPC error (${msg.error.code ?? -1})`));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Server -> client request (e.g. session/request_permission).
    if (msg.method && msg.id !== undefined) {
      void handleIncomingRequest(session, msg);
      return;
    }

    // Server -> client notification (streamed text chunks).
    if (msg.method === "session/update") {
      const update = asRecord(msg.params?.update);
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = asRecord(update.content);
        if (typeof content.text === "string") {
          session.textChunks.push(content.text);
        }
      }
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
    const child = spawn(manifest.binary, [...manifest.args], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(manifest.env ?? {}),
        ...(extraEnv ?? {}),
      },
    }) as ChildProcessWithoutNullStreams;

    const session: ActiveAcpSession = {
      sessionId,
      nativeSessionId: resumeNativeSessionId ?? "",
      cwd,
      model,
      child,
      nextRpcId: 1,
      pending: new Map(),
      buffer: "",
      textChunks: [],
      closed: false,
    };

    child.stdout.on("data", (chunk: Buffer) => {
      session.buffer += chunk.toString("utf8");
      let idx = session.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = session.buffer.slice(0, idx);
        session.buffer = session.buffer.slice(idx + 1);
        handleIncomingLine(session, line);
        idx = session.buffer.indexOf("\n");
      }
    });

    child.on("close", () => {
      session.closed = true;
      for (const pending of session.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`ACP process for "${manifest.id}" exited unexpectedly`));
      }
      session.pending.clear();
    });

    await callRpc(session, "initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: "openscout", version: "1.0.0" },
    });

    if (resumeNativeSessionId) {
      const loaded = asRecord(
        await callRpc(session, "session/load", {
          sessionId: resumeNativeSessionId,
          cwd,
          mcpServers: [],
        }),
      );
      session.nativeSessionId =
        (typeof loaded.sessionId === "string" && loaded.sessionId)
        || resumeNativeSessionId;
    } else {
      const created = asRecord(
        await callRpc(session, "session/new", {
          cwd,
          mcpServers: [],
          ...(model ? { model } : {}),
        }),
      );
      session.nativeSessionId =
        (typeof created.sessionId === "string" && created.sessionId)
        || sessionId;
    }

    sessions.set(sessionId, session);
    return session;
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
              nativeSessionId: session.nativeSessionId,
              cwd: session.cwd,
              ...(session.model ? { model: session.model } : {}),
            };
          },

          async resume(input: DriveResumeInput): Promise<DriveSessionHandle> {
            localSessionCounter += 1;
            const sessionId = input.sessionId?.trim() || `${manifest.id}-session-${localSessionCounter}`;
            const session = await spawnAcpSession(
              input.cwd,
              sessionId,
              input.env,
              input.nativeSessionId,
              input.model,
            );
            return {
              sessionId: session.sessionId,
              nativeSessionId: session.nativeSessionId,
              cwd: session.cwd,
              ...(session.model ? { model: session.model } : {}),
            };
          },

          async send(sessionId: string, input: DriveMessageInput): Promise<DriveTurnResult> {
            const session = sessions.get(sessionId);
            if (!session || session.closed) {
              throw new Error(`No active ACP session "${sessionId}" for harness "${manifest.id}"`);
            }
            session.textChunks = [];
            const result = await callRpc(
              session,
              "session/prompt",
              {
                sessionId: session.nativeSessionId,
                prompt: [{ type: "text", text: input.prompt }],
              },
              input.timeoutMs ?? manifest.requestTimeoutMs,
            );
            return {
              sessionId: session.sessionId,
              nativeSessionId: session.nativeSessionId,
              output: extractTextFromPromptResult(result, session.textChunks),
              status: "completed",
              ...(session.model ? { model: session.model } : {}),
            };
          },

          async steer(sessionId: string, input: DriveSteerInput): Promise<DriveTurnResult> {
            const session = sessions.get(sessionId);
            if (!session || session.closed) {
              throw new Error(`No active ACP session "${sessionId}" for harness "${manifest.id}"`);
            }
            session.textChunks = [];
            const result = await callRpc(session, "session/prompt", {
              sessionId: session.nativeSessionId,
              prompt: [{ type: "text", text: input.instruction }],
              steer: true,
            });
            return {
              sessionId: session.sessionId,
              nativeSessionId: session.nativeSessionId,
              output: extractTextFromPromptResult(result, session.textChunks),
              status: "steered",
              ...(session.model ? { model: session.model } : {}),
            };
          },

          async interrupt(sessionId: string): Promise<void> {
            const session = sessions.get(sessionId);
            if (!session || session.closed) return;
            sendJsonRpc(session, {
              method: "session/cancel",
              params: { sessionId: session.nativeSessionId },
            });
          },

          async stop(sessionId: string): Promise<void> {
            const session = sessions.get(sessionId);
            if (!session) return;
            sessions.delete(sessionId);
            session.closed = true;
            for (const pending of session.pending.values()) {
              clearTimeout(pending.timer);
              pending.reject(new Error(`ACP session "${sessionId}" stopped`));
            }
            session.pending.clear();
            try {
              session.child.stdin.end();
              session.child.kill("SIGTERM");
            } catch {
              // ignore shutdown error
            }
          },
        }
      : undefined;

  return {
    id: manifest.id,
    config: {
      schemaVersion: manifest.schemaVersion,
      transport: manifest.transport,
      permissionMode: manifest.permissionMode,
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
