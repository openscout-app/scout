import { CloudSandboxError } from "./index.js";

export function checkEventId(id: string) {
  if (!/^[!-~]{1,512}$/.test(id)) throw new CloudSandboxError("invalid_last_event_id");
}

// Bound one incomplete frame, not the entire connection. Decode only complete
// lines so a chunk boundary can split even a multi-byte UTF-8 character.
export async function* frames(response: Response, signal: AbortSignal) {
  if (!response.body) throw new CloudSandboxError("cursor_invalid_stream");
  const reader = response.body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  const frame = new Uint8Array(256 * 1024);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, start = 0, cr = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) return;
      for (const byte of chunk.value) {
        if (cr && byte === 10) { cr = false; continue; }
        cr = byte === 13;
        if (size === frame.length) throw new CloudSandboxError("cursor_stream_frame_too_large");
        if (!cr && byte !== 10) { frame[size++] = byte; continue; }
        if (size !== start) {
          frame[size++] = 10;
          start = size;
          continue;
        }
        if (!size) continue;
        const lines = decoder.decode(frame.subarray(0, size)).split("\n");
        size = start = 0;
        let type = "message", id: string | undefined;
        const data: string[] = [];
        for (const line of lines) {
          const colon = line.indexOf(":");
          if (colon < 1) continue;
          const value = line.slice(colon + 1).replace(/^ /, "");
          switch (line.slice(0, colon)) {
            case "event": type = value; break;
            case "id": checkEventId(value); id = value; break;
            case "data": data.push(value); break;
          }
        }
        if (!data.length || type === "interaction_update") continue;
        if (type === "error") throw new CloudSandboxError("cursor_stream_error");
        const value = JSON.parse(data.join("\n"));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new CloudSandboxError("cursor_invalid_stream");
        yield { type, id, data: value as Record<string, unknown> };
      }
    }
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}
