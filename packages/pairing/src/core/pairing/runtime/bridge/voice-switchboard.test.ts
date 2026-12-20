import { describe, expect, test } from "bun:test";
import {
  connectSwitchboardBridge,
  readSwitchboardBridgeState,
  sendSwitchboardBridgeAudio,
  sendSwitchboardBridgeCommand,
  streamSwitchboardBridge,
} from "./voice-switchboard.ts";

describe("pairing bridge voice-switchboard", () => {
  test("reads state and setup in parallel with bearer auth", async () => {
    const calls: string[] = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-token");
      if (String(url).includes("/setup")) {
        return new Response(JSON.stringify({ virtualMicInstalled: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ callId: "swb_1", connected: false }), { status: 200 });
    }) as typeof fetch;

    const result = await readSwitchboardBridgeState("swb_1", {
      fetch: mockFetch,
      baseUrl: () => "http://127.0.0.1:43120",
      token: () => "test-token",
    });

    expect(result.room).toEqual({ callId: "swb_1", connected: false });
    expect(result.setup).toEqual({ virtualMicInstalled: true });
    expect(calls).toEqual([
      "GET http://127.0.0.1:43120/api/voice/switchboard/state?callId=swb_1",
      "GET http://127.0.0.1:43120/api/voice/switchboard/setup",
    ]);
  });

  test("connects, sends commands, and forwards audio chunks", async () => {
    const received: Array<{ path: string; body: unknown }> = [];
    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      const parsedUrl = new URL(String(url));
      received.push({
        path: parsedUrl.pathname,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      if (parsedUrl.pathname.endsWith("/audio")) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ ok: true, callId: "swb_live" }), { status: 200 });
    }) as typeof fetch;

    const deps = {
      fetch: mockFetch,
      baseUrl: () => "http://127.0.0.1:43120",
      token: () => "test-token",
    };

    await connectSwitchboardBridge(undefined, deps);
    await sendSwitchboardBridgeCommand(
      { callId: "swb_live", event: { type: "jack.patch", jackId: "jack-2", exclusive: true } },
      deps,
    );
    await sendSwitchboardBridgeAudio({ callId: "swb_live", pcmBase64: "AAAA" }, deps);

    expect(received).toEqual([
      { path: "/api/voice/switchboard/native/connect", body: {} },
      {
        path: "/api/voice/switchboard/command",
        body: { callId: "swb_live", event: { type: "jack.patch", jackId: "jack-2", exclusive: true } },
      },
      { path: "/api/voice/switchboard/native/audio", body: { callId: "swb_live", pcmBase64: "AAAA" } },
    ]);
  });

  test("parses SSE control and audio events cleanly", async () => {
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            ": keepalive\n\nevent: room.snapshot\ndata: {\"type\":\"room.snapshot\",\"room\":{\"callId\":\"swb_1\"}}\n\nevent: audio\ndata: {\"seq\":1,\"sampleRate\":24000,\"pcmBase64\":\"AQID\"}\n\n",
          ),
        );
        controller.close();
      },
    });

    const mockFetch = (async () =>
      new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      })) as typeof fetch;

    const events = [];
    for await (const env of streamSwitchboardBridge("swb_1", undefined, {
      fetch: mockFetch,
      baseUrl: () => "http://127.0.0.1:43120",
      token: () => "test-token",
    })) {
      events.push(env);
    }

    expect(events).toEqual([
      { event: "room.snapshot", data: { type: "room.snapshot", room: { callId: "swb_1" } } },
      { event: "audio", data: { seq: 1, sampleRate: 24000, pcmBase64: "AQID" } },
    ]);
  });
});
