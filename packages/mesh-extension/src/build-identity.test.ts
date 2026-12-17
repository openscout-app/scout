import { describe, expect, test } from "bun:test";

import { bridgeBuildIdentity, bridgeIdentityHeaders, parseBridgeBuildIdentity } from "./build-identity.ts";

describe("bridge build identity", () => {
  test("reads the identity scripts/build.ts embeds", () => {
    const raw = JSON.stringify({ version: "0.10.2", commit: "e8cd50c69623", builtAt: "2026-12-16T21:36:47.000Z", protocol: 1, channel: "release" });
    expect(parseBridgeBuildIdentity(raw, "0.0.0")).toEqual({
      version: "0.10.2", commit: "e8cd50c69623", builtAt: "2026-12-16T21:36:47.000Z", protocol: 1, channel: "release",
    });
  });

  test("falls back to a source identity when nothing was embedded", () => {
    expect(parseBridgeBuildIdentity(undefined, "0.3.9")).toEqual({ version: "0.3.9", commit: null, builtAt: null, protocol: 1, channel: "source" });
    expect(parseBridgeBuildIdentity("{", "0.3.9").channel).toBe("source");
    expect(bridgeBuildIdentity().channel).toBe("source");
  });

  test("sends version, protocol and channel on every connect", () => {
    expect(bridgeIdentityHeaders(parseBridgeBuildIdentity(undefined, "0.10.2"))).toEqual({
      "x-scout-bridge-version": "0.10.2", "x-scout-bridge-protocol": "1", "x-scout-bridge-channel": "source",
    });
  });
});

test("the bridge sends its identity on the relay upgrade", async () => {
  const { startScoutMeshMcpBridge } = await import("./mesh-bridge.ts");
  const { RuntimeHttpClient } = await import("./http-client.ts");
  let resolveHeaders: (headers: Headers) => void = () => {};
  const seen = new Promise<Headers>((resolve) => { resolveHeaders = resolve; });
  const relay = Bun.serve({
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname === "/bridge") {
        resolveHeaders(request.headers);
        return server.upgrade(request) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: { message() {} },
  });
  const client = new RuntimeHttpClient({ brokerUrl: "http://127.0.0.1:1", fetch: (async () => new Response("down", { status: 503 })) as unknown as typeof fetch });
  const handle = await startScoutMeshMcpBridge({
    relayUrl: relay.url.origin, token: "relay-token", senderId: "bridge", currentDirectory: "/", toolNames: ["whoami"], client,
    identity: { version: "0.10.2", commit: "e8cd50c69623", builtAt: "2026-12-16T21:36:47.000Z", protocol: 1, channel: "release" },
  });
  try {
    const headers = await seen;
    expect(headers.get("authorization")).toBe("Bearer relay-token");
    expect(headers.get("x-scout-bridge-version")).toBe("0.10.2");
    expect(headers.get("x-scout-bridge-commit")).toBe("e8cd50c69623");
    expect(headers.get("x-scout-bridge-channel")).toBe("release");
    expect(headers.get("x-scout-bridge-protocol")).toBe("1");
  } finally {
    await handle.close();
    relay.stop(true);
  }
});
