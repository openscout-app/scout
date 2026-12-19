import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";
import {
  AGENT_HARNESSES,
  createScoutExecutionResolution,
  type ActorIdentity,
  type AgentHarness,
  type ConversationDefinition,
  type FlightRecord,
  type FlightSessionTraceEntry,
  type InvocationRequest,
  type MessageRecord,
  type ScoutAttribution,
  type ScoutFallbackRunReceipt,
  type ScoutFallbackRunRecord,
  type ScoutFallbackRunReport,
} from "@openscout/protocol";

import { brokerAttributionFor, SenderUnverifiedError } from "./broker-attribution.js";
import { scoutFallbackRunReportSchema } from "./broker-command-boundary-schemas.js";
import { deliveryRequestInvocationId } from "./broker-delivery-receipt-recovery.js";

export const FALLBACK_RUN_SOURCE = "direct-fallback";
/** Request text and output together; larger runs arrive through their receipt file. */
export const FALLBACK_RUN_BODY_LIMIT_BYTES = 16 * 1024 * 1024;
const FALLBACK_RECEIPT_LIMIT_BYTES = 64 * 1024 * 1024;
const RECEIPT_SWEEP_INTERVAL_MS = 60_000;
/** A run is stopped after 10 minutes, so an open receipt this old has no caller left. */
const ABANDONED_RUN_MS = 15 * 60_000;
const REQUEST_NOT_SAVED = "The request text was not saved with this fallback run.";

export type BrokerFallbackRunServiceOptions = {
  nodeId: string;
  systemActorId: string;
  /** Directories callers leave receipts in. */
  receiptDirectories: readonly string[];
  personActorIds: () => ReadonlySet<string>;
  invocation: (id: string) => InvocationRequest | null | undefined;
  flightForInvocation: (id: string) => FlightRecord | null | undefined;
  upsertActor: (actor: ActorIdentity) => Promise<unknown>;
  ensureActor: (actorId: string) => Promise<void>;
  ensureConversation: (input: { requesterId: string; targetAgentId: string }) => Promise<ConversationDefinition>;
  recordInvocation: (invocation: InvocationRequest, options: { flight: FlightRecord; message: MessageRecord }) => Promise<unknown>;
  now?: () => number;
  log?: (message: string) => void;
};

/** One run has one id: a report and its receipt file name the same request and start time. */
function fallbackRunKey(run: Pick<ScoutFallbackRunReport, "requestId" | "startedAt">): string {
  return createHash("sha256").update(JSON.stringify([run.requestId, run.startedAt])).digest("hex");
}

export function fallbackRunInvocationId(run: Pick<ScoutFallbackRunReport, "requestId" | "startedAt">): string {
  return `inv.fallback.${fallbackRunKey(run)}`;
}

function agentHarness(value: string): AgentHarness | undefined {
  return (AGENT_HARNESSES as readonly string[]).includes(value) ? value as AgentHarness : undefined;
}

type ReadReceipt =
  | { state: "pending"; run: ScoutFallbackRunReport; raw: Record<string, unknown> }
  | { state: "running" }
  | { state: "done" };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** A version 1 receipt kept no request text, requester or output. Take what it holds. */
function reportFromVersion1(raw: Record<string, unknown>, name: string): unknown {
  const preview = text(raw.stderrPreview)?.trim();
  const ok = raw.ok === true;
  return {
    requestId: text(raw.requestId) ?? `receipt:${name}`,
    projectPath: raw.projectPath,
    harness: raw.harness,
    ...(text(raw.model) ? { model: raw.model } : {}),
    ...(preview && /^session id: ([0-9a-f-]{36})$/m.test(preview)
      ? { nativeSessionId: /^session id: ([0-9a-f-]{36})$/m.exec(preview)![1] } : {}),
    // Version 1 kept only the time the run ended.
    startedAt: raw.createdAt,
    completedAt: raw.createdAt,
    ok,
    ...(typeof raw.exitCode === "number" ? { exitCode: raw.exitCode } : {}),
    ...(!ok ? { error: `${String(raw.harness)} exited with code ${String(raw.exitCode)}.${
      preview ? ` The receipt kept the start of its error output:\n${preview}` : ""}` } : {}),
    fallbackReason: raw.fallbackReason,
  };
}

/**
 * Records asks a caller ran itself because this runtime did not answer. The
 * run is over, so it becomes a finished ask: nothing is dispatched or woken.
 */
export class BrokerFallbackRunService {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly settledReceipts = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private sweeping: Promise<number> | undefined;

  constructor(private readonly options: BrokerFallbackRunServiceOptions) {}

  start(): void {
    const sweep = () => void this.importPendingReceipts().catch((error) => {
      this.options.log?.(`fallback receipt import failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    sweep();
    this.timer = setInterval(sweep, RECEIPT_SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  record(run: ScoutFallbackRunReport, attribution: ScoutAttribution): Promise<ScoutFallbackRunRecord> {
    const next = this.queue.then(() => this.recordNow(run, attribution));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Records every finished receipt not yet recorded. Returns how many it recorded. */
  importPendingReceipts(): Promise<number> {
    return this.sweeping ??= this.sweepReceipts().finally(() => { this.sweeping = undefined; });
  }

  private async recordNow(run: ScoutFallbackRunReport, attribution: ScoutAttribution): Promise<ScoutFallbackRunRecord> {
    const key = fallbackRunKey(run);
    const invocationId = fallbackRunInvocationId(run);
    const existing = this.options.invocation(invocationId);
    const existingFlight = existing ? this.options.flightForInvocation(invocationId) : undefined;
    if (existing && existingFlight) {
      return {
        invocationId, flightId: existingFlight.id, messageId: existing.messageId!, conversationId: existing.conversationId!,
        targetAgentId: existing.targetAgentId, state: existingFlight.state === "completed" ? "completed" : "failed", recorded: false,
      };
    }

    const { nodeId } = this.options;
    const requesterId = attribution.actorId;
    const targetAgentId = `fallback.${key.slice(0, 32)}`;
    const messageId = `msg.fallback.${key}`;
    const flightId = `flt.fallback.${key}`;
    const projectName = basename(run.projectPath) || run.projectPath;
    const harness = agentHarness(run.harness);
    const state = run.ok ? "completed" as const : "failed" as const;
    const completedAt = Math.max(run.startedAt, run.completedAt);
    const sessionId = run.nativeSessionId?.trim() || undefined;
    const executionResolution = createScoutExecutionResolution({
      requested: { harness: run.harness, ...(run.requestedModel ?? run.model ? { model: run.requestedModel ?? run.model } : {}) },
      resolved: { harness: run.harness, ...(run.model ? { model: run.model } : {}) },
      ...(sessionId ? { sessionId } : {}),
      resolvedAt: run.startedAt,
    });
    // The runtime may have taken the first attempt before the connection dropped.
    const acceptedInvocationId = deliveryRequestInvocationId(run.requesterId ?? requesterId, run.requestId);
    const fallbackRun = {
      reason: run.fallbackReason,
      projectPath: run.projectPath,
      harness: run.harness,
      ...(run.requestedModel ? { requestedModel: run.requestedModel } : {}),
      ...(run.model ? { model: run.model } : {}),
      ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      requestRecorded: run.body !== undefined,
      requesterKnown: requesterId !== this.options.systemActorId,
      ...(this.options.invocation(acceptedInvocationId) ? { acceptedInvocationId } : {}),
    };
    const metadata = { source: FALLBACK_RUN_SOURCE, requestId: run.requestId, attribution, fallbackRun };

    await this.options.ensureActor(requesterId);
    // A session with no endpoint: it names who did the work and can never be woken.
    await this.options.upsertActor({
      id: targetAgentId,
      kind: "session",
      displayName: `${run.harness} in ${projectName}`,
      labels: ["session", FALLBACK_RUN_SOURCE],
      metadata: {
        source: FALLBACK_RUN_SOURCE,
        harness: run.harness,
        ...(run.model ? { model: run.model } : {}),
        project: projectName,
        projectRoot: run.projectPath,
        ...(sessionId ? { sessionId } : {}),
      },
    });
    const conversation = await this.options.ensureConversation({ requesterId, targetAgentId });
    const body = run.body?.trim() ? run.body : REQUEST_NOT_SAVED;
    const sessionTrace: FlightSessionTraceEntry[] = sessionId ? [{
      sessionId, nodeId, ...(harness ? { harness } : {}), strategy: FALLBACK_RUN_SOURCE, executionResolution,
      startedAt: run.startedAt, lastAcknowledgedAt: completedAt, endedAt: completedAt,
    }] : [];
    const summary = `Ran directly in ${run.harness} because the runtime did not answer (${run.fallbackReason}).`;
    await this.options.recordInvocation({
      id: invocationId,
      origin: { source: "unknown" },
      requestId: run.requestId,
      requesterId,
      requesterNodeId: nodeId,
      targetAgentId,
      targetNodeId: nodeId,
      action: "consult",
      task: body,
      conversationId: conversation.id,
      messageId,
      execution: { ...(harness ? { harness } : {}), ...(run.model ? { model: run.model } : {}), session: "new" },
      executionResolution,
      ensureAwake: false,
      stream: false,
      labels: [FALLBACK_RUN_SOURCE],
      createdAt: run.startedAt,
      metadata: { ...metadata, taskVersion: 1, taskHomeNodeId: nodeId, relayChannel: "dm", projectRoot: run.projectPath },
    }, {
      flight: {
        id: flightId,
        invocationId,
        requesterId,
        targetAgentId,
        state,
        summary: redactSecrets(summary),
        ...(run.output?.trim() ? { output: redactSecrets(run.output) } : {}),
        ...(!run.ok ? { error: redactSecrets(run.error?.trim() || `${run.harness} failed without an error message.`) } : {}),
        startedAt: run.startedAt,
        completedAt,
        labels: [FALLBACK_RUN_SOURCE],
        metadata: {
          source: FALLBACK_RUN_SOURCE,
          fallbackRun,
          ...(sessionTrace.length ? { sessionTrace } : {}),
          ...(!run.ok ? { failureStage: "direct_fallback", failureCause: "harness_error" } : {}),
        },
      },
      message: {
        id: messageId,
        conversationId: conversation.id,
        actorId: requesterId,
        originNodeId: nodeId,
        class: "agent",
        body,
        audience: { notify: [], delivery: "none" },
        visibility: "private",
        policy: "durable",
        createdAt: run.startedAt,
        metadata,
      },
    });
    return { invocationId, flightId, messageId, conversationId: conversation.id, targetAgentId, state, recorded: true };
  }

  private async sweepReceipts(): Promise<number> {
    let recorded = 0;
    for (const directory of new Set(this.options.receiptDirectories)) {
      const names = await readdir(directory).catch(() => [] as string[]);
      for (const name of names.filter((item) => /^fallback-[\w-]+\.json$/.test(item)).sort()) {
        const path = join(directory, name);
        if (this.settledReceipts.has(path)) continue;
        try {
          const receipt = await this.readReceipt(path, name);
          if (receipt.state === "running") continue;
          if (receipt.state === "pending") {
            const record = await this.record(receipt.run, this.receiptAttribution(receipt.run));
            await this.markImported(path, receipt.raw, record.invocationId);
            if (record.recorded) recorded += 1;
          }
        } catch (error) {
          // A receipt that cannot be read stays on disk; other failures retry next sweep.
          const unreadable = error instanceof UnreadableReceiptError;
          this.options.log?.(`fallback receipt ${name} was not recorded: ${error instanceof Error ? error.message : String(error)}`);
          if (!unreadable) continue;
        }
        this.settledReceipts.add(path);
      }
    }
    if (recorded > 0) this.options.log?.(`recorded ${recorded} direct fallback run(s) from receipts`);
    return recorded;
  }

  private async readReceipt(path: string, name: string): Promise<ReadReceipt> {
    const info = await lstat(path);
    if (!info.isFile()) throw new UnreadableReceiptError("not a regular file");
    if (info.size > FALLBACK_RECEIPT_LIMIT_BYTES) throw new UnreadableReceiptError("file is too large");
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    } catch {
      throw new UnreadableReceiptError("not valid JSON");
    }
    if (!raw || typeof raw !== "object" || raw.mode !== "direct_fallback") throw new UnreadableReceiptError("not a fallback receipt");
    if (raw.imported) return { state: "done" };
    let candidate: unknown = raw.schemaVersion === 2 ? raw.run : reportFromVersion1(raw, name);
    if (raw.schemaVersion === 2 && raw.running === true) {
      const open = raw.run as Partial<ScoutFallbackRunReport> | undefined;
      const now = (this.options.now ?? Date.now)();
      if (typeof open?.startedAt !== "number" || now - open.startedAt < ABANDONED_RUN_MS) return { state: "running" };
      candidate = { ...open, ok: false, completedAt: now, error: "The caller stopped before this run reported a result." };
    }
    const parsed = scoutFallbackRunReportSchema.safeParse(candidate);
    if (!parsed.success) throw new UnreadableReceiptError(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
    return { state: "pending", run: parsed.data, raw };
  }

  /** A file proves no person sent it, so a claim to be one is kept as a claim. */
  private receiptAttribution(run: ScoutFallbackRunReport): ScoutAttribution {
    const { systemActorId } = this.options;
    const system = { actorId: systemActorId, rootActorId: systemActorId, source: "system" as const };
    if (!run.requesterId) return system;
    try {
      return brokerAttributionFor({ claimedActorId: run.requesterId, personActorIds: this.options.personActorIds() });
    } catch (error) {
      if (error instanceof SenderUnverifiedError) return { ...system, claimedActorId: run.requesterId };
      throw error;
    }
  }

  private async markImported(path: string, raw: Record<string, unknown>, invocationId: string): Promise<void> {
    const imported: ScoutFallbackRunReceipt["imported"] = { at: (this.options.now ?? Date.now)(), invocationId };
    const temporary = `${path}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ ...raw, imported }, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

class UnreadableReceiptError extends Error {}
