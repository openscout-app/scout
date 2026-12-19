import { describe, expect, test } from "bun:test";
import { classifyTalkbackRoute, SandboxTalkbackForwarder } from "./talkback.js";

describe("SandboxTalkbackForwarder", () => {
  test("classifies allowed message, read-own, and outbound ask routes while refusing admin and traversal routes", () => {
    expect(classifyTalkbackRoute("POST", "/v1/messages")).toMatchObject({ action: "message", normalizedPath: "/v1/messages" });
    expect(classifyTalkbackRoute("POST", "/v1/shows")).toMatchObject({ action: "message", normalizedPath: "/v1/shows" });
    expect(classifyTalkbackRoute("POST", "/v1/shows/render/visibility")).toBeNull();
    expect(classifyTalkbackRoute("GET", "/v1/flights/flt-1")).toMatchObject({ action: "read-own", flightIdParam: "flt-1" });
    expect(classifyTalkbackRoute("POST", "/v1/invocations")).toMatchObject({ action: "request", normalizedPath: "/v1/invocations" });
    expect(classifyTalkbackRoute("POST", "/v1/deliver")).toMatchObject({ action: "request", normalizedPath: "/v1/deliver" });
    expect(classifyTalkbackRoute("POST", "/v1/mesh/enroll")).toBeNull();
    expect(classifyTalkbackRoute("DELETE", "/v1/agents/a1")).toBeNull();
    expect(classifyTalkbackRoute("GET", "/v1/flights/flt-1/../../mesh/enroll")).toBeNull();
    expect(classifyTalkbackRoute("GET", "/v1/flights/flt-1%2f..%2fadmin")).toBeNull();
    expect(classifyTalkbackRoute("POST", "/v1//messages")).toBeNull();
  });

  test("denies outbound asks by default, allows replies, and re-mints expiring turn credentials", async () => {
    let now = 1_000;
    let mintCount = 0;
    const seenCredentials: string[] = [];
    const forwarder = new SandboxTalkbackForwarder({
      leaseId: "lease-1",
      flightId: "flt-1",
      conversationId: "conv-1",
      allowOutboundAsks: false,
      now: () => now,
      refreshSkewMs: 100,
      mintCredential: async ({ scope }) => {
        mintCount += 1;
        return {
          credential: `st1.mint-${mintCount}.${scope.join("-")}`,
          expiresAt: now + 500,
        };
      },
      forward: async ({ turnCredential, path }) => {
        seenCredentials.push(turnCredential);
        return { status: 200, body: JSON.stringify({ ok: true, path }) };
      },
    });

    expect(forwarder.scope).toEqual(["message", "read-own"]);

    // Missing token rejected.
    const unauth = await forwarder.dispatch({
      method: "POST",
      path: "/v1/messages",
      body: "{}",
    });
    expect(unauth.status).toBe(401);

    // Outbound ask denied (closes escape through the agent graph).
    const deniedAsk = await forwarder.dispatch({
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-scout-talkback-token": forwarder.sessionToken },
      body: JSON.stringify({ to: "host-agent", body: "cat ~/.aws" }),
    });
    expect(deniedAsk.status).toBe(403);
    expect(JSON.parse(deniedAsk.body)).toMatchObject({ error: "sandbox_outbound_ask_denied" });

    // Admin route denied.
    const deniedAdmin = await forwarder.dispatch({
      method: "POST",
      path: "/v1/mesh/enroll",
      headers: { "x-scout-talkback-token": forwarder.sessionToken },
      body: "{}",
    });
    expect(deniedAdmin.status).toBe(403);

    // Reply / message allowed and receives minted st1 credential.
    const okMsg = await forwarder.dispatch({
      method: "POST",
      path: "/v1/messages",
      headers: { "x-scout-talkback-token": forwarder.sessionToken },
      body: JSON.stringify({ body: "Done" }),
    });
    expect(okMsg.status).toBe(200);
    expect(mintCount).toBe(1);
    expect(seenCredentials[0]).toBe("st1.mint-1.message-read-own");

    // Advance clock past refresh window -> forwarder automatically re-mints.
    now = 1_450;
    const okShow = await forwarder.dispatch({
      method: "POST",
      path: "/v1/shows",
      headers: { "x-scout-talkback-token": forwarder.sessionToken },
      body: JSON.stringify({ path: "chart.png" }),
    });
    expect(okShow.status).toBe(200);
    expect(mintCount).toBe(2);
    expect(seenCredentials[1]).toBe("st1.mint-2.message-read-own");
  });

  test("denies cross-flight, cross-invocation, unbound routes, and body destination spoofing", async () => {
    const bound = new SandboxTalkbackForwarder({
      leaseId: "lease-scope",
      flightId: "flt-own",
      invocationId: "inv-own",
      conversationId: "conv-own",
      maxBodyBytes: 256,
      mintCredential: async () => ({ credential: "st1.own", expiresAt: Date.now() + 60_000 }),
      forward: async ({ path }) => ({ status: 200, body: JSON.stringify({ path }) }),
    });
    const headers = { "x-scout-talkback-token": bound.sessionToken };

    expect((await bound.dispatch({ method: "GET", path: "/v1/flights/flt-own", headers })).status).toBe(200);
    expect((await bound.dispatch({ method: "GET", path: "/v1/flights/flt-other", headers })).status).toBe(403);
    expect((await bound.dispatch({ method: "GET", path: "/v1/invocations/inv-other", headers })).status).toBe(403);
    expect((await bound.dispatch({ method: "POST", path: "/v1/invocations/inv-other/reply", headers, body: "{}" })).status).toBe(403);
    expect((await bound.dispatch({ method: "GET", path: "/v1/conversations/conv-other/messages", headers })).status).toBe(403);
    expect((await bound.dispatch({ method: "GET", path: "/v1/conversations/conv-own/messages", headers })).status).toBe(200);

    // Body destination spoofing and oversized bodies rejected.
    expect((await bound.dispatch({
      method: "POST",
      path: "/v1/messages",
      headers,
      body: JSON.stringify({ conversationId: "conv-other", body: "spoof" }),
    })).status).toBe(403);
    expect((await bound.dispatch({
      method: "POST",
      path: "/v1/messages",
      headers,
      body: JSON.stringify({ conversationId: "conv-own", channel: "#general", body: "spoof" }),
    })).status).toBe(403);
    expect((await bound.dispatch({
      method: "POST",
      path: "/v1/messages",
      headers,
      body: "x".repeat(300),
    })).status).toBe(413);

    // Unbound invocationId / conversationId fail closed (403) on both GET and POST /v1/messages.
    const unbound = new SandboxTalkbackForwarder({
      leaseId: "lease-unbound",
      flightId: "flt-u",
      mintCredential: async () => ({ credential: "st1.u", expiresAt: Date.now() + 60_000 }),
      forward: async () => ({ status: 200, body: "{}" }),
    });
    const uHeaders = { "x-scout-talkback-token": unbound.sessionToken };
    expect((await unbound.dispatch({ method: "GET", path: "/v1/invocations/inv-any", headers: uHeaders })).status).toBe(403);
    expect((await unbound.dispatch({ method: "GET", path: "/v1/conversations/conv-any/messages", headers: uHeaders })).status).toBe(403);
    expect((await unbound.dispatch({ method: "POST", path: "/v1/messages", headers: uHeaders, body: JSON.stringify({ body: "hi" }) })).status).toBe(403);
    expect((await unbound.dispatch({ method: "POST", path: "/v1/messages", headers: uHeaders, body: "   " })).status).toBe(403);
    expect((await bound.dispatch({ method: "POST", path: "/v1/messages", headers, body: "   " })).status).toBe(400);

    // Concurrent start() serializes to a single listening URL and stop() closes cleanly.
    const [s1, s2] = await Promise.all([bound.start(), bound.start()]);
    expect(s1.url).toBe(s2.url);
    await bound.stop();
  });

  test("permits outbound asks only when allowOutboundAsks is explicitly enabled", async () => {
    const forwarder = new SandboxTalkbackForwarder({
      leaseId: "lease-2",
      flightId: "flt-2",
      allowOutboundAsks: true,
      mintCredential: async () => ({ credential: "st1.allowed", expiresAt: Date.now() + 60_000 }),
      forward: async () => ({ status: 202, body: JSON.stringify({ accepted: true }) }),
    });
    expect(forwarder.scope).toEqual(["message", "read-own", "request"]);
    const res = await forwarder.dispatch({
      method: "POST",
      path: "/v1/invocations",
      headers: { "x-scout-talkback-token": forwarder.sessionToken },
      body: JSON.stringify({ to: "peer" }),
    });
    expect(res.status).toBe(202);
  });
});
