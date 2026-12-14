import { mkdtempSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch } from "./process.js";
import { connect, HttpError, type Kind, type KernelTarget, type Target } from "./target.js";
import { subscribe } from "./streams.js";
import { histogram, slope, type Sample } from "./score.js";

export const profiles = {
  smoke: { duration: 5, writers: 2, readers: 2, subscribers: 4, slow: 1, kills: 0 },
  soak: { duration: 60, writers: 4, readers: 4, subscribers: 20, slow: 3, kills: 1 },
  torture: { duration: 120, writers: 8, readers: 8, subscribers: 100, slow: 10, kills: 3 },
};
type Config = typeof profiles.smoke & { module?: string; targetName?: string };
type Ack = {
  kind: Kind;
  id: string;
  record?: unknown;
  seq?: number;
  deliveryId?: string;
  field: string;
  value: string;
};
function message(i: number) {
  const id = "request-" + i;
  return {
    id,
    requestId: id,
    conversationId: "room",
    actorId: "operator",
    originNodeId: "perf",
    class: "agent",
    audience: { notify: ["worker"], invoke: [] },
    body: id + " review changes " + "x".repeat(i % 5 ? 1024 : 8192),
    visibility: "workspace",
    policy: "durable",
    createdAt: Date.now(),
  };
}

async function writeBatch(t: Target, i: number, acks: Ack[]) {
  const m = message(i);
  const result = await t.write("messages", m);
  const messageId = result.id;
  acks.push({ kind: "messages", ...result, field: "body", value: m.body });
  if (i % 3 === 0) {
    const retry = await t.write("messages", m, true);
    if (retry.id !== messageId || retry.seq !== result.seq) throw new Error("Duplicate retry committed");
  }
  const deliveryId = result.deliveryId ?? "delivery-" + messageId;
  if (!t.kernel && !result.deliveryId) throw new Error("No delivery planned");
  const delivery = await t.write("deliveries", {
    id: "attempt-" + i,
    deliveryId,
    messageId,
    attempt: 1,
    createdAt: Date.now(),
    targetId: "worker",
    status: "acknowledged",
  });
  acks.push({ kind: "deliveries", ...delivery, deliveryId, field: "status", value: "acknowledged" });
  const flight = await t.write("flights", {
    id: "flight-" + i,
    invocationId: "inv-" + i,
    requesterId: "operator",
    targetAgentId: "worker",
    state: "failed",
    error: "worker offline",
    summary: m.id,
    startedAt: m.createdAt,
    completedAt: Date.now(),
  });
  acks.push({ kind: "flights", ...flight, field: "summary", value: m.id });
  const question = await t.write("decisions", {
    id: "operator-question:" + messageId,
    kind: "question",
    state: "open",
    acceptanceState: "none",
    title: "Proceed?",
    summary: "Proceed?",
    createdById: "worker",
    askedById: "worker",
    ownerId: "operator",
    nextMoveOwnerId: "operator",
    conversationId: "room",
    createdAt: m.createdAt,
    updatedAt: Date.now(),
    metadata: { operatorNeedMessageId: messageId },
  });
  acks.push({ kind: "decisions", ...question, field: "state", value: "open" });
}

export async function run(config: Config, random = Math.random, signal?: AbortSignal) {
  const { duration, writers, readers, subscribers, slow, kills } = config;
  if (
    ![writers, readers, subscribers, slow, kills].every(Number.isSafeInteger) ||
    Math.min(writers, readers, subscribers) < 1 ||
    slow < 0 ||
    slow >= subscribers ||
    kills < 0 ||
    !Number.isFinite(duration) ||
    duration <= 0
  )
    throw new Error("Invalid workload configuration");
  const kernel: KernelTarget | undefined = config.module ? (await import(config.module)).default : undefined;
  if (config.module && !kernel?.start) throw new Error("Expected default KernelTarget export");
  const root = mkdtempSync(join(tmpdir(), "perf-"));
  const start = performance.now();
  const latency: Record<string, number[]> = {};
  const samples: Sample[] = [];
  const acks: Ack[] = [];
  const streams = { events: 0, reconnects: 0, resumes: 0, resets: 0, shed: 0, silent: 0 };
  let restarts = 0,
    maxBytes = 0,
    lost = 0,
    divergent = 0,
    verified = 0,
    index = 0;
  const measure = (op: string, ms: number, bytes: number) => {
    (latency[op] ??= []).push(ms);
    maxBytes = Math.max(maxBytes, bytes);
  };
  async function verify(t: Target) {
    let next = 0;
    const head = await t.head();
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < acks.length) {
          const a = acks[next++];
          try {
            const record = await t.point(a.kind, a.id, a.deliveryId, "verify");
            if (!record) lost++;
            else if (
              record.id !== a.id ||
              (a.record ? !isDeepStrictEqual(record, a.record) || head < a.seq! : record[a.field] !== a.value)
            )
              divergent++;
            else verified++;
          } catch (e) {
            if (e instanceof HttpError && e.status === 404) lost++;
            else throw e;
          }
        }
      }),
    );
  }
  try {
    for (let round = 0; round <= kills; round++) {
      signal?.throwIfAborted();
      const server = launch(root, config.module);
      const t = connect(server, kernel, measure);
      const controller = new AbortController();
      const tasks: Promise<void>[] = [];
      let stopping = false;
      const cancel = () => {
        stopping = true;
        controller.abort();
        // Interrupt any in-flight HTTP operations. The finally block reaps
        // the child before the outer cleanup removes its state.
        void server.stop();
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        await t.ready(!round);
        if (round) {
          await verify(t);
          restarts++;
        }
        signal?.throwIfAborted();
        const sample = async () => {
          const data = await server.sample();
          samples.push({ round, ms: performance.now() - start, ...data, maxBytes });
          if (data.rss > 1024 ** 3) throw new Error("RSS > 1 GiB");
        };
        await sample();
        signal?.throwIfAborted();
        const clients = Array.from({ length: subscribers }, (_, i) =>
          subscribe(t, i < slow, streams, controller.signal, random),
        );
        const failure = Promise.withResolvers<never>();
        const watch = (p: Promise<void>) => {
          tasks.push(p);
          p.catch(failure.reject);
        };
        for (const c of clients) watch(c.done);
        const interruptHandshake = () => failure.reject(signal?.reason);
        signal?.addEventListener("abort", interruptHandshake, { once: true });
        const timeout = setTimeout(() => failure.reject(new Error("Timed out waiting for SSE headers")), 8000);
        try {
          await Promise.race([Promise.all(clients.map((c) => c.started)), failure.promise]);
        } finally {
          signal?.removeEventListener("abort", interruptHandshake);
          clearTimeout(timeout);
        }
        const until = performance.now() + (duration * 1000) / (kills + 1);
        const workers: Promise<void>[] = [];
        function repeat(work: () => Promise<void>, pause: number) {
          const worker = (async () => {
            do {
              await work();
              await Bun.sleep(pause);
            } while (!stopping && performance.now() < until);
          })();
          workers.push(worker);
          watch(worker);
        }
        for (let w = 0; w < writers; w++) repeat(() => writeBatch(t, index++, acks), 10);
        for (let r = 0; r < readers; r++) {
          let n = r;
          repeat(async () => {
            const i = n++ % 4;
            if (i === 3 && acks.length) await t.point("messages", acks[0].id);
            else await t.page(i % 3);
          }, 10);
        }
        let sampling = false;
        const sampler = setInterval(() => {
          if (!sampling) {
            sampling = true;
            watch(
              sample().finally(() => {
                sampling = false;
              }),
            );
          }
        }, 500);
        try {
          await Promise.race([Promise.all(workers), failure.promise]);
        } finally {
          clearInterval(sampler);
        }
        await sample();
        for (const c of clients) c.drain();
        if (slow) await Bun.sleep(100);
        controller.abort();
        await Promise.all(tasks);
        if (server.child.exitCode !== null) throw new Error("Target died under load");
        if (round < kills) {
          const m = message(index++);
          const result = await t.interrupt(message(index++), m);
          if (result) acks.push({ kind: "messages", ...result, field: "body", value: m.body });
        } else await verify(t);
      } finally {
        signal?.removeEventListener("abort", cancel);
        stopping = true;
        controller.abort();
        await Promise.allSettled(tasks);
        await server.stop();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const { module, targetName, ...workload } = config;
  return {
    target: targetName ?? (kernel ? "kernel" : "broker"),
    workload,
    elapsedMs: performance.now() - start,
    restarts,
    acknowledged: acks.length,
    verified,
    lost,
    divergent,
    convergence: verified / (verified + lost + divergent),
    maxBytes,
    streams,
    peakRss: Math.max(...samples.map((s) => s.rss)),
    rssMBMin: slope(samples),
    latency: Object.fromEntries(Object.entries(latency).map(([key, values]) => [key, histogram(values)])),
    samples,
  };
}
