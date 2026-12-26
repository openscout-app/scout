// @openscout/adapters — Structured MCP Unix-socket channel for live interactive Claude Code sessions.
// Fixes from R1 audits:
// - Respects OPENSCOUT_HOME + MAX_SOCKET_PATH_BYTES = 103 fallback
// - Reports `conflict` (`multiple_surfaces`) when >1 live Claude process owns the same session
// - Fails closed (`unavailable`) on ping timeout, refusal, or hostPid mismatch (NEVER degrades to cold `--resume`!)
// - Honors post-wire uncertainty (`nothingSent: false`) after beforeWrite fires.

import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdapterCapabilities,
  AdapterHandle,
  AdapterProbeResult,
  AdapterSendInput,
  AdapterSendResult,
  DeliveryAdapter,
  HarnessIdentity,
  Session,
  SurfaceChoice,
  TurnEventSink,
} from "@openscout/core";
import type { ClaudeLiveRecord } from "./provider.js";

const CHANNEL_SCHEMA = "scout.claude-channel.request.v1";
const MAX_SOCKET_PATH_BYTES = 103;

export interface ClaudeChannelAdapterOptions {
  readonly socketDir?: string;
  readonly timeoutMs?: number;
}

export function claudeChannelSocketPath(sessionId: string, socketDir?: string): string {
  const baseDir =
    socketDir
    ?? process.env.OPENSCOUT_CLAUDE_CHANNEL_DIR
    ?? join(process.env.OPENSCOUT_HOME ?? join(homedir(), ".openscout"), "run", "cc");
  const digest = createHash("sha256").update(sessionId).digest().subarray(0, 8).toString("hex");
  const primary = join(baseDir, `${digest}.sock`);
  if (Buffer.byteLength(primary, "utf8") <= MAX_SOCKET_PATH_BYTES) {
    return primary;
  }
  // Fallback under tmpdir when HOME / test paths exceed POSIX sun_path 103-byte limit.
  const shortDigest = createHash("sha256").update(`${baseDir}:${sessionId}`).digest().subarray(0, 10).toString("base64url");
  return join(tmpdir(), `sc-${shortDigest}.sock`);
}

type ChannelReply =
  | { readonly ok: true; readonly sessionId: string; readonly hostPid: number | null }
  | { readonly ok: false; readonly code: string; readonly message: string };

function callChannelSocket(socketPath: string, payload: Record<string, unknown>, timeoutMs: number): Promise<ChannelReply> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath);
    let written = false;
    let buffer = "";
    let done = false;
    const finish = (reply: ChannelReply) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    const timer = setTimeout(
      () =>
        finish({
          ok: false,
          code: written ? "channel_no_answer" : "channel_unavailable",
          message: "Claude channel timed out.",
        }),
      timeoutMs,
    );
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      written = true;
      socket.write(`${JSON.stringify({ schema: CHANNEL_SCHEMA, ...payload })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, nl)) as ChannelReply);
      } catch {
        finish({ ok: false, code: "channel_refused", message: "Unreadable channel reply." });
      }
    });
    socket.on("error", (err: NodeJS.ErrnoException) => {
      const absent = !written && (err.code === "ENOENT" || err.code === "ECONNREFUSED" || err.code === "ENOTSOCK");
      finish({ ok: false, code: absent ? "channel_unavailable" : "channel_no_answer", message: err.message });
    });
    socket.on("close", () => {
      finish({ ok: false, code: written ? "channel_no_answer" : "channel_unavailable", message: "Channel closed." });
    });
  });
}

export class ClaudeChannelAdapter implements DeliveryAdapter {
  readonly id = "claude-channel";
  readonly harness = "claude";
  readonly surfaceTier = "protocol" as const;
  readonly priority = 20;
  readonly capabilities: AdapterCapabilities = {
    canResume: false,
    canSpawn: false,
    canFork: false,
    canSteer: false,
    canQueue: false,
    canDraft: false,
    canAnswer: false,
    canInterrupt: false,
    canClose: false,
  };

  private readonly socketDir?: string;
  private readonly timeoutMs: number;

  constructor(options: ClaudeChannelAdapterOptions = {}) {
    this.socketDir = options.socketDir;
    this.timeoutMs = options.timeoutMs ?? 3_000;
  }

  async probe(session: Session, identity: HarnessIdentity): Promise<AdapterProbeResult> {
    if (identity.harness !== "claude" || !identity.nativeId) {
      return { state: "cold" };
    }
    const records = (identity.runtimeHints?.liveRecords as readonly ClaudeLiveRecord[] | undefined) ?? [];
    if (records.length === 0) {
      return { state: "cold" };
    }

    // Multiple live interactive Claude processes on one nativeId -> surface conflict (NEVER silently pick records[0]!).
    if (records.length > 1) {
      const surfaces: SurfaceChoice[] = records.map((r) => ({
        adapterId: this.id,
        surfaceTier: "protocol",
        location: `Claude channel ${identity.nativeId!.slice(0, 8)} (pid ${r.pid})`,
        activity: mapRecordActivity(r.status),
        pid: r.pid,
      }));
      return {
        state: "conflict",
        reason: `Multiple live Claude processes (${records.map((r) => r.pid).join(", ")}) hold session ${identity.nativeId}.`,
        surfaces,
      };
    }

    const record = records[0]!;
    const socketPath = claudeChannelSocketPath(identity.nativeId, this.socketDir);
    const ping = await callChannelSocket(socketPath, { op: "ping", sessionId: identity.nativeId }, this.timeoutMs);

    if (!ping.ok) {
      if (ping.code === "channel_unavailable") {
        // Socket doesn't exist — return `cold` so pipeline checks `identity.externalLivePids`
        // and honestly refuses with `live_session_not_attachable`.
        return { state: "cold" };
      }
      // Socket exists but timed out or refused -> fail closed as unavailable!
      return {
        state: "unavailable",
        reason: `Claude channel probe failed (${ping.code}): ${ping.message}`,
        location: `Claude channel ${identity.nativeId.slice(0, 8)} (pid ${record.pid})`,
      };
    }

    if (ping.sessionId !== identity.nativeId || ping.hostPid !== record.pid) {
      // Stale channel answering for wrong session or PID after /clear or /resume -> fail closed!
      return {
        state: "unavailable",
        reason: `Claude channel identity mismatch (expected session ${identity.nativeId} / pid ${record.pid}, got ${ping.sessionId} / pid ${ping.hostPid}).`,
        location: `Claude channel ${identity.nativeId.slice(0, 8)} (pid ${record.pid})`,
      };
    }

    const handle: AdapterHandle = {
      adapterId: this.id,
      harness: "claude",
      surfaceTier: "protocol",
      sessionId: session.id,
      nativeId: identity.nativeId,
      location: `Claude channel ${identity.nativeId.slice(0, 8)} (pid ${record.pid})`,
      activity: mapRecordActivity(record.status),
      pid: record.pid,
      metadata: { socketPath, sessionId: identity.nativeId, expectedHostPid: record.pid },
    };

    return { state: "live", handle };
  }

  async send(handle: AdapterHandle, input: AdapterSendInput, _sink: TurnEventSink): Promise<AdapterSendResult> {
    const meta = handle.metadata as { socketPath?: string; sessionId?: string; expectedHostPid?: number } | undefined;
    if (!meta?.socketPath || !meta.sessionId || typeof meta.expectedHostPid !== "number") {
      return {
        accepted: false,
        code: "surface_unavailable",
        message: "Claude channel handle metadata is missing.",
        nothingSent: true,
      };
    }

    await input.beforeWrite();
    const reply = await callChannelSocket(
      meta.socketPath,
      {
        op: "deliver",
        sessionId: meta.sessionId,
        body: input.body,
        expectedHostPid: meta.expectedHostPid,
      },
      this.timeoutMs,
    );

    if (!reply.ok) {
      // Bytes already crossed the socket after beforeWrite; only explicit pre-delivery refusal guarantees nothingSent.
      const guaranteedNothingSent = reply.code === "channel_unavailable" || reply.code === "host_pid_mismatch";
      return {
        accepted: false,
        code: guaranteedNothingSent ? "surface_unavailable" : "uncertain_delivery",
        message: reply.message,
        nothingSent: guaranteedNothingSent,
      };
    }

    if (reply.sessionId !== meta.sessionId || reply.hostPid !== meta.expectedHostPid) {
      return {
        accepted: false,
        code: "uncertain_delivery",
        message: "Claude channel owner changed during delivery.",
        nothingSent: false,
      };
    }

    // Channel accepted the prompt into the live interactive TUI (no turn result stream -> `delivered`).
    return {
      accepted: true,
      nativeId: meta.sessionId,
      deliveredOnly: true,
    };
  }
}

function mapRecordActivity(status: ClaudeLiveRecord["status"]): AdapterHandle["activity"] {
  if (status === "waiting") return "waiting";
  if (status === "busy") return "busy";
  if (status === "idle" || status === "shell") return "idle";
  return "unknown";
}
