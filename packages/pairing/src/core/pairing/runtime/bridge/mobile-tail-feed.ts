import { openScoutBrokerEventStream } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import { z } from "zod";
import { resolveScoutBrokerUrl } from "../../../broker/service.ts";

// Strip any future fields, even if a newer host starts returning them.
const phoneEvent = z.object({
  id: z.string(), ts: z.number(), source: z.string(), sessionId: z.string(), pid: z.number(),
  parentPid: z.number().nullable(), project: z.string(), cwd: z.string(), harness: z.string(),
  kind: z.string(), summary: z.string(),
});
const edit = z.object({
  op: z.enum(["reset", "append", "pulse"]), revision: z.number().int().positive(),
  drop: z.number().int().nonnegative(), events: z.array(phoneEvent).max(200),
});

/** A subscription starts with a replacement. A missing edit, an old runtime
 * sending a raw feed, or a stalled transport closes it. Reopening resolves
 * the runtime address again and starts at the writer's current page. */
export async function* followMobileTail(limit: number, signal?: AbortSignal, deps = {
  open: openScoutBrokerEventStream, url: resolveScoutBrokerUrl,
}) {
  if (signal?.aborted) return;
  const base = deps.url();
  const controller = new AbortController();
  const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const watchdog = setTimeout(() => controller.abort(), 45_000); // three missed 15s observations
  watchdog.unref?.();
  let stream: Awaited<ReturnType<typeof openScoutBrokerEventStream>> | undefined;
  try {
    stream = await deps.open(base, "/v1/tail/stream?projection=sessions&format=page&limit=" + limit, {
      socketPath: resolveBrokerSocketPathForBaseUrl(base), signal: active,
    });
    if (!stream.ok || !stream.body || !stream.contentType.includes("text/event-stream")) return;
    const decoder = new TextDecoder();
    let pending = "", revision = 0, count = 0;
    for await (const chunk of stream.body) {
      if (active.aborted) return;
      pending += decoder.decode(chunk, { stream: true });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      // Same incomplete-frame budget as the other local tail consumer.
      if (pending.length > 4_000_000) return;
      for (const frame of frames) {
        if (active.aborted) return;
        if (!/^event: *tail\.page\r?$/m.test(frame)) return;
        const data = /^data: *(.*)$/m.exec(frame)?.[1];
        if (!data) return;
        const page = edit.parse(JSON.parse(data));
        if (page.op === "pulse") {
          if (!revision || page.revision !== revision || page.events.length || page.drop) return;
        } else {
          if (page.revision !== revision + 1 || (!revision && page.op !== "reset")) return;
          if (page.op === "reset") count = 0;
          if (page.drop > count || (count += page.events.length - page.drop) > limit) return;
          revision = page.revision;
        }
        watchdog.refresh();
        yield page;
      }
    }
  } finally {
    clearTimeout(watchdog);
    controller.abort();
    stream?.close();
  }
}
