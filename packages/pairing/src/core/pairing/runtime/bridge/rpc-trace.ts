// Opt-in timing for paired read RPCs.
//
// Off unless OPENSCOUT_BRIDGE_RPC_TRACE=1. When on, each traced read writes one
// `rpc:trace` line to bridge.log with phase timings and sizes. It carries no
// params, query, result, device, host or credential data. `rpcId` is the
// client's own JSON-RPC request id, echoed only when it is a short token, so a
// client can match its measured round trip to this line. Only the methods in
// TRACED_METHODS are traced.

import { log } from "./log.ts";

export const RPC_TRACE_ENV = "OPENSCOUT_BRIDGE_RPC_TRACE";

const TRACED_METHODS = new Set(["mobile/agents", "mobile/comms/conversations"]);
const SAFE_RPC_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export type RpcTransportKind = "direct" | "relay" | "plaintext";

/** Stamp taken when an inbound frame reaches the bridge, before decrypt. */
export interface RpcIngress {
  /** performance.now() at frame arrival. 0 when tracing is off. */
  at: number;
  /** Size of the inbound frame in bytes. */
  frameBytes: number;
  transport: RpcTransportKind;
}

export function rpcTraceEnabled(): boolean {
  return process.env[RPC_TRACE_ENV] === "1";
}

export function markRpcIngress(frame: string | Uint8Array, transport: RpcTransportKind): RpcIngress | undefined {
  if (!rpcTraceEnabled()) return undefined;
  const frameBytes = typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
  return { at: performance.now(), frameBytes, transport };
}

export function isTracedRpcMethod(method: unknown): method is string {
  return typeof method === "string" && TRACED_METHODS.has(method);
}

export interface RpcTraceEvent {
  method: string;
  rpcId?: string | number;
  transport: RpcTransportKind;
  ok: boolean;
  /** JSON-RPC error code, or "throw" when the handler rejected. */
  errorCode?: number | "throw";
  /** Frame arrival to dispatch: decrypt and parse. */
  ingressMs: number;
  /** How long a macrotask queued at dispatch waited: event-loop backlog. */
  loopWaitMs: number;
  /** handleRPC, including any awaited reads. */
  handlerMs: number;
  /** JSON.stringify of the response. */
  encodeMs: number;
  /** transport.send: encrypt and socket write. */
  sendMs: number;
  /** Frame arrival to send complete. Compare with the client's RPC time. */
  totalMs: number;
  requestBytes: number;
  responseBytes: number;
  /** Epoch ms at send complete, for rough clock alignment with the client. */
  sentAtMs: number;
}

export function safeRpcId(id: unknown): string | number | undefined {
  if (typeof id === "number" && Number.isFinite(id)) return id;
  if (typeof id === "string" && SAFE_RPC_ID.test(id)) return id;
  return undefined;
}

const round = (n: number) => Math.round(n * 100) / 100;

export function emitRpcTrace(event: RpcTraceEvent): void {
  const rounded: RpcTraceEvent = {
    ...event,
    ingressMs: round(event.ingressMs),
    loopWaitMs: round(event.loopWaitMs),
    handlerMs: round(event.handlerMs),
    encodeMs: round(event.encodeMs),
    sendMs: round(event.sendMs),
    totalMs: round(event.totalMs),
  };
  if (rounded.rpcId === undefined) delete rounded.rpcId;
  if (rounded.errorCode === undefined) delete rounded.errorCode;
  log.info("rpc:trace", "read", rounded);
}
