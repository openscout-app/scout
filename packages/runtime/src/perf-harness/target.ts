import { signLocalAdminRequest } from "../mesh-access-local-auth.js";
import type { Server } from "./process.js";

export type Kind = "messages" | "flights" | "deliveries" | "decisions";
export type Row = Record<string, unknown> & { id: string };
export interface KernelTarget {
  start(config: { root: string; port: number }): unknown;
  collection?(kind: Kind | "conversations"): string;
  command?(kind: Kind, record: Row, idem: string): unknown;
  headers?(method: string, path: string, body?: string): Record<string, string>;
  setup?(request: RequestJson): Promise<void>;
}
type RequestJson = (op: string, path: string, input?: unknown) => Promise<any>;
export class HttpError extends Error {
  constructor(
    readonly status: number,
    op: string,
    detail: string,
  ) {
    super(op + " HTTP " + status + ": " + detail.slice(0, 180));
  }
}
export function connect(
  server: Server,
  kernel: KernelTarget | undefined,
  measure: (op: string, ms: number, bytes: number) => void,
) {
  const collection = (kind: Kind | "conversations") => encodeURIComponent(kernel?.collection?.(kind) ?? kind);
  let destinationKeyId = "";
  const headers = (method: string, path: string, body?: string) =>
    kernel
      ? (kernel.headers?.(method, path, body) ?? {})
      : destinationKeyId
        ? signLocalAdminRequest(server.key, { method, path, body, destinationKeyId })
        : {};
  const request: RequestJson = async (op, path, input) => {
    const body = JSON.stringify(input);
    const method = body ? "POST" : "GET";
    const start = performance.now();
    const response = await fetch(server.url + path, {
      method,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", ...headers(method, path, body) },
    });
    const bytes = await response.bytes();
    if (!response.ok) throw new HttpError(response.status, op, new TextDecoder().decode(bytes));
    if (op) measure(op, performance.now() - start, bytes.length);
    return JSON.parse(new TextDecoder().decode(bytes));
  };
  async function ready(first: boolean) {
    const until = Date.now() + 15000;
    for (;;) {
      if (server.child.exitCode !== null || server.child.signalCode !== null)
        throw new Error("Target exited during boot");
      try {
        if (kernel) {
          const head = await request("head", "/v1/head");
          if (!Number.isSafeInteger(head.seq)) throw new Error("Invalid head");
          break;
        }
        destinationKeyId = (await request("", "/v1/node")).card.keyId;
        const health = await request("", "/health");
        if (
          health.projection?.state === "ready" &&
          health.startup?.mutationsAdmitted &&
          health.startup.state === "ready"
        )
          break;
      } catch (error) {
        if (Date.now() > until) throw error;
      }
      if (Date.now() > until) throw new Error("Target readiness timeout");
      await Bun.sleep(40);
    }
    if (!first) return;
    if (kernel) return kernel.setup?.(request);
    await request("", "/v1/actors", { id: "operator", kind: "person", displayName: "Operator" });
    await request("", "/v1/agents", {
      id: "worker",
      kind: "agent",
      definitionId: "worker",
      displayName: "Worker",
      handle: "worker",
      selector: "@worker",
      defaultSelector: "@worker",
      agentClass: "general",
      capabilities: ["chat"],
      wakePolicy: "on_demand",
      homeNodeId: "perf",
      authorityNodeId: "perf",
      advertiseScope: "local",
      labels: [],
    });
    await request("", "/v1/conversations", {
      id: "room",
      kind: "channel",
      title: "room",
      visibility: "workspace",
      shareMode: "local",
      authorityNodeId: "perf",
      participantIds: ["operator", "worker"],
    });
    await request("", "/v1/commands", {
      op: "invocation.create", idem: "perf-inv",
      record: {
        id: "perf-inv",
        requesterId: "operator",
        requesterNodeId: "perf",
        targetActorId: "worker", targetAgentId: "worker",
        action: "consult",
        task: "review",
        ensureAwake: false,
        stream: false,
        createdAt: Date.now(),
      },
    });
  }
  const command = (kind: Kind, row: Row) =>
    kernel?.command?.(kind, row, row.id) ?? {
      collection: kernel?.collection?.(kind) ?? kind,
      record: row,
      idem: row.id,
    };

  // Keep one real HTTP write incomplete across the crash, while a separate
  // complete command races commit. No server-side fault hooks required.
  async function interrupt(row: Row, racing: Row) {
    const path = kernel ? "/v1/commands" : "/v1/messages";
    const body = JSON.stringify(kernel ? command("messages", row) : row);
    const url = new URL(server.url);
    const fields = new Headers({
      ...headers("POST", path, body),
      Host: url.host,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
    });
    const partial = [
      "POST " + path + " HTTP/1.1",
      ...Array.from(fields, ([k, v]) => k + ": " + v),
      "",
      body.slice(0, -1),
    ].join("\r\n");
    let rejected = false;
    const socket = await Bun.connect({
      hostname: url.hostname,
      port: Number(url.port),
      socket: {
        data() {
          rejected = true;
        },
        error() {
          rejected = true;
        },
        close() {
          rejected = true;
        },
      },
    });
    try {
      if (socket.write(partial) !== Buffer.byteLength(partial)) throw new Error("Incomplete fault injection");
      await Bun.sleep(5);
      if (rejected) throw new Error("Target did not accept partial request");
      const pending = write("messages", racing).catch((e: NodeJS.ErrnoException) => {
        if (!["ECONNRESET", "EPIPE", "ECONNREFUSED", "ConnectionClosed"].includes(e.code ?? "")) throw e;
        return undefined;
      });
      const [ack] = await Promise.all([pending, Bun.sleep(1).then(server.stop)]);
      if (server.child.signalCode !== "SIGKILL") throw new Error("SIGKILL not observed");
      return ack;
    } finally {
      socket.terminate();
    }
  }
  async function write(kind: Kind, row: Row, retry = false) {
    const op = retry ? "retry" : kind;
    if (kernel) {
      const result = await request(op, "/v1/commands", command(kind, row));
      if (!Number.isSafeInteger(result.seq) || !result.record?.id) throw new Error("Invalid command response");
      return { id: result.record.id as string, seq: result.seq as number, record: result.record as Row };
    }
    if (kind === "deliveries") {
      await request(op, "/v1/delivery-attempts", row);
    } else if (kind === "decisions") {
      await request(op, "/v1/collaboration/records", row);
    } else {
      const result = await request(
        op,
        "/v1/" + kind,
        kind === "flights" ? { ...row, invocationId: "perf-inv" } : row,
      );
      if (kind === "messages") {
        if (retry && !result.duplicate) throw new Error("Retry not deduplicated");
        return { id: result.message.id as string, deliveryId: result.deliveries[0]?.id as string | undefined };
      }
    }
    return { id: row.id };
  }
  async function point(kind: Kind, id: string, deliveryId?: string, op = "point") {
    if (!kernel && kind === "deliveries") {
      const rows: Row[] = await request(op, "/v1/delivery-attempts?deliveryId=" + encodeURIComponent(deliveryId!));
      return rows.find((row) => row.id === id);
    }
    const result = await request(op, "/v1/" + collection(kind) + "/" + encodeURIComponent(id));
    return kernel ? (result.record ?? result) : result[kind.slice(0, -1)];
  }
  const head = async () => (kernel ? ((await request("head", "/v1/head")).seq as number) : 0);
  const stream = (after: number) => (kernel ? "/v1/changes/stream?after=" + after : "/v1/events/stream");
  async function page(i: number) {
    if (i === 0) return request("list", "/v1/" + collection("conversations") + "?limit=8");
    if (i === 1) return request("thread", "/v1/" + collection("messages") + "?conversationId=room&limit=8");
    if (!kernel) return request("changes", "/v1/events?limit=8");
    try {
      return await request("changes", "/v1/changes?limit=8&after=" + Math.max(0, (await head()) - 8));
    } catch (e) {
      if (!(e instanceof HttpError) || ![409, 410].includes(e.status)) throw e;
      return request("changes", "/v1/changes?limit=8&after=" + (await head()));
    }
  }
  return { ready, write, interrupt, point, page, head, stream, headers, url: server.url, kernel };
}
export type Target = ReturnType<typeof connect>;
