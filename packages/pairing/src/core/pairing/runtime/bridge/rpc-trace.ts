// Opt-in timing for the paired mobile reads that go through the secure tRPC
// relay path.
//
// Off unless OPENSCOUT_BRIDGE_RPC_TRACE=1. When on, each traced query writes one
// `rpc:trace` line to bridge.log with phase timings and sizes. The line carries
// no params, input, result, error text, device, host or credential data. The
// only client-supplied value kept is the JSON-RPC id, and only when it is a
// bounded non-negative integer, so a client can match its measured round trip.

import { log } from "./log.ts";

export const RPC_TRACE_ENV = "OPENSCOUT_BRIDGE_RPC_TRACE";

/** The only paths traced. Matched exactly, so `path` in a line is one of these constants. */
const TRACED_QUERY_PATHS: ReadonlySet<string> = new Set(["mobile.agents", "mobile.commsConversations"]);
const MAX_TRACE_SEQ = 2 ** 31 - 1;

/** Stamp taken when an inbound frame reaches the bridge, before decrypt. */
export interface RpcIngress {
  /** performance.now() at frame arrival. */
  at: number;
  /** Size of the inbound frame in bytes. */
  frameBytes: number;
}

export function markRpcIngress(frame: string | Uint8Array): RpcIngress | undefined {
  if (process.env[RPC_TRACE_ENV] !== "1") return undefined;
  const frameBytes = typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
  return { at: performance.now(), frameBytes };
}

function isTracedQuery(type: unknown, path: unknown): path is string {
  return type === "query" && typeof path === "string" && TRACED_QUERY_PATHS.has(path);
}

/** The client's sequence id, only if it is a small non-negative integer. */
export function traceSeq(id: unknown): number | undefined {
  return typeof id === "number" && Number.isInteger(id) && id >= 0 && id <= MAX_TRACE_SEQ ? id : undefined;
}

interface RpcTraceEvent {
  path: string;
  seq?: number;
  transport: "relay";
  ok: boolean;
  /** Frame arrival to dispatch: decrypt and parse. */
  ingressMs: number;
  /** How long a macrotask queued at dispatch waited: event-loop backlog. */
  loopWaitMs?: number;
  /** callTRPCProcedure, including any awaited reads. */
  handlerMs: number;
  /** JSON.stringify of the response. */
  encodeMs: number;
  /** send: encrypt and socket write. */
  sendMs: number;
  /** Frame arrival to send complete. Compare with the client's RPC time. */
  totalMs: number;
  requestBytes: number;
  responseBytes: number;
  /** Epoch ms at send complete, for rough clock alignment with the client. */
  sentAtMs: number;
}

const round = (n: number) => Math.round(n * 100) / 100;

function emitRpcTrace(event: RpcTraceEvent): void {
  const out: RpcTraceEvent = {
    ...event,
    ingressMs: round(event.ingressMs),
    loopWaitMs: event.loopWaitMs === undefined ? undefined : round(event.loopWaitMs),
    handlerMs: round(event.handlerMs),
    encodeMs: round(event.encodeMs),
    sendMs: round(event.sendMs),
    totalMs: round(event.totalMs),
  };
  if (out.seq === undefined) delete out.seq;
  log.info("rpc:trace", "read", out);
}

/** Phase clock for one traced query. Emits one line from sent(); never reads input or result. */
export function startReadTrace(ingress: RpcIngress, id: unknown, type: unknown, path: unknown) {
  if (!isTracedQuery(type, path)) return;
  const queryPath = path;
  const dispatchAt = performance.now();
  let loopWaitMs: number | undefined;
  setImmediate(() => { loopWaitMs = performance.now() - dispatchAt; });
  let handlerAt = dispatchAt, encodedAt = dispatchAt, done = false;
  return {
    handlerDone() { if (!done) handlerAt = performance.now(); },
    encoded() { encodedAt = performance.now(); },
    sent(ok: boolean, json?: string) {
      if (done) return;
      done = true;
      const now = performance.now();
      if (!ok) encodedAt = now;
      emitRpcTrace({
        path: queryPath, seq: traceSeq(id), transport: "relay", ok,
        ingressMs: dispatchAt - ingress.at, loopWaitMs,
        handlerMs: handlerAt - dispatchAt, encodeMs: encodedAt - handlerAt, sendMs: ok ? now - encodedAt : 0,
        totalMs: now - ingress.at, requestBytes: ingress.frameBytes,
        responseBytes: json ? Buffer.byteLength(json) : 0, sentAtMs: Date.now(),
      });
    },
  };
}
