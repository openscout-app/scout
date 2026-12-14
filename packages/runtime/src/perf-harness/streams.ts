import { get, type IncomingMessage } from "node:http";
import type { Target } from "./target.js";

export type StreamStats = {
  events: number;
  reconnects: number;
  resumes: number;
  resets: number;
  shed: number;
  silent: number;
};
export function subscribe(
  target: Target,
  slow: boolean,
  stats: StreamStats,
  signal: AbortSignal,
  random: () => number,
) {
  if (slow) return stall(target, stats, signal);
  let events = 0;
  let lastEvent = 0;
  let gap = 0;
  let cursor = "";
  const started = Promise.withResolvers<void>();
  const run = async () => {
    let after = await target.head();
    let failures = 0;
    while (!signal.aborted) {
      const path = target.stream(after);
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = get(
          target.url + path,
          {
            agent: false,
            signal,
            headers: {
              ...target.headers("GET", path),
              accept: "text/event-stream",
              ...(cursor ? { "Last-Event-ID": cursor } : {}),
            },
          },
          resolve,
        );
        req.on("error", reject);
        req.setTimeout(5000, () => req.destroy(new Error("SSE timeout")));
      });
      if (signal.aborted) {
        res.destroy();
        return;
      }
      if (++failures > 8) {
        res.destroy();
        throw new Error("SSE reconnect loop");
      }
      if (res.statusCode === 409 || res.statusCode === 410) {
        res.destroy();
        stats.resets++;
        cursor = "";
        after = await target.head();
        continue;
      }
      if (res.statusCode !== 200 || !res.headers["content-type"]?.startsWith("text/event-stream")) {
        res.destroy();
        throw new Error("Invalid SSE response: " + res.statusCode);
      }
      if (cursor) stats.resumes++;

      started.resolve();
      let buffer = "";
      let dropAfter = 4 + Math.floor(random() * 16);
      const abort = () => res.destroy();
      signal.addEventListener("abort", abort, { once: true });
      res.setEncoding("utf8");
      try {
        for await (const chunk of res) {
          buffer += chunk;
          let boundary;
          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const frame = buffer.slice(0, boundary.index);
            buffer = buffer.slice(boundary.index + boundary[0].length);
            if (!/^data:/m.test(frame) || /^event: *(hello|heartbeat|snapshot|ping)\s*$/m.test(frame)) continue;
            const id = /^id: *([^\r\n]+)/m.exec(frame)?.[1];
            if (target.kernel && !id) throw new Error("Missing change cursor");
            if (id) {
              cursor = id;
              const seq = Number(id.split(":").at(-1));
              if (target.kernel && (!Number.isSafeInteger(seq) || seq < after))
                throw new Error("Invalid change cursor");
              if (Number.isSafeInteger(seq)) after = seq;
            }
            failures = 0;
            stats.events++;
            events++;
            const now = performance.now();
            if (lastEvent) gap = Math.max(gap, now - lastEvent);
            lastEvent = now;
            dropAfter--;
          }
          if (buffer.length > 1024 * 1024) throw new Error("Unbounded SSE frame");
          if (dropAfter <= 0) break;
        }
      } catch (e) {
        if (!res.aborted && !signal.aborted) throw e;
      } finally {
        signal.removeEventListener("abort", abort);
        res.destroy();
      }
      if (!signal.aborted) stats.reconnects++;
    }
  };
  const done = run().catch((error) => {
    if (!signal.aborted) {
      started.reject(error);
      throw error;
    }
  });
  return {
    started: started.promise,
    done,
    drain() {
      if (!events || Math.max(gap, performance.now() - lastEvent) > 3000) stats.silent++;
    },
  };
}

// Pause the TCP receive window itself, not just a fetch reader (which may
// continue draining the network into the driver's heap).
function stall(target: Target, stats: StreamStats, signal: AbortSignal) {
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let resume = () => {};
  let connected = false;
  async function run() {
    const path = target.stream(await target.head());
    const url = new URL(target.url);
    const headers = new Headers({
      ...target.headers("GET", path),
      Host: url.host,
      Connection: "close",
      Accept: "text/event-stream",
    });
    const request = ["GET " + path + " HTTP/1.1", ...Array.from(headers, ([k, v]) => k + ": " + v), "", ""].join(
      "\r\n",
    );
    let buffer = "";
    const client = await Bun.connect({
      hostname: url.hostname,
      port: Number(url.port),
      socket: {
        open(socket) {
          socket.write(request);
        },
        data(socket, data) {
          if (connected) return;
          buffer += data.toString();
          const end = buffer.indexOf("\r\n\r\n");
          if (end === -1 && buffer.length < 16384) return;
          if (
            !/^HTTP\/1\.1 200 /.test(buffer) ||
            !/^content-type: *text\/event-stream/im.test(buffer.slice(0, end))
          ) {
            started.reject(new Error("Stalled subscriber handshake failed"));
            socket.terminate();
            return;
          }
          connected = true;
          socket.pause();
          resume = () => socket.resume();
          started.resolve();
        },
        error() {
          closed.resolve();
        },
        close() {
          closed.resolve();
        },
      },
    });
    const abort = () => {
      client.terminate();
      closed.resolve();
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      await closed.promise;
      if (!connected) throw new Error("SSE closed before headers");
      if (!signal.aborted) stats.shed++;
    } finally {
      signal.removeEventListener("abort", abort);
      client.terminate();
    }
  }
  const done = run().catch((e) => {
    if (!signal.aborted) {
      started.reject(e);
      throw e;
    }
  });
  return { started: started.promise, done, drain: () => resume() };
}
