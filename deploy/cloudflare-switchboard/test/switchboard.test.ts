import { describe, expect, mock, test } from "bun:test";
import {
  defaultAgentId,
  hasConfiguredOperatorSecret,
  mintCsrfToken,
  mintSessionCookie,
  verifyCsrfToken,
  verifyOperatorPassphrase,
  verifySessionCookie,
} from "../src/auth.js";
import { signStandardWebhook } from "../src/switchboard.js";

// @cloudflare/workers-oauth-provider imports cloudflare:workers, which bun lacks in unit tests.
mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
const { default: worker, SwitchboardDurableObject } = await import("../src/index.js");

class FakeStorage {
  readonly store = new Map<string, unknown>();
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.store.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.store.set(key, structuredClone(value));
  }
}

async function mcpCall(
  doObj: InstanceType<typeof SwitchboardDurableObject>,
  agent: string,
  caller: string,
  payload: Record<string, unknown>,
) {
  return doObj.fetch(new Request("https://switchboard.internal/internal/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-scout-agent": agent,
      "x-scout-caller": caller,
      "x-scout-host": "scout-switchboard.alice.workers.dev",
    },
    body: JSON.stringify(payload),
  }));
}

async function callTool(
  doObj: InstanceType<typeof SwitchboardDurableObject>,
  agent: string,
  caller: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const res = await mcpCall(doObj, agent, caller, {
    jsonrpc: "2.0",
    id: crypto.randomUUID(),
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  const rpc = await res.json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
  return { isError: Boolean(rpc.result.isError), data: JSON.parse(rpc.result.content[0]!.text) as Record<string, any> };
}

describe("BYO Cloudflare Switchboard auth helpers", () => {
  test("fail-closed passphrase check, signed cookies, CSRF tokens, and non-colliding handles", async () => {
    expect(hasConfiguredOperatorSecret(undefined)).toBe(false);
    expect(hasConfiguredOperatorSecret("short")).toBe(false);
    const secret = "correct-horse-battery-staple-2026";
    expect(hasConfiguredOperatorSecret(secret)).toBe(true);
    expect(await verifyOperatorPassphrase(secret, secret)).toBe(true);
    expect(await verifyOperatorPassphrase("wrong-passphrase", secret)).toBe(false);

    const cookie = await mintSessionCookie(secret);
    expect(await verifySessionCookie(`scout_sb_session=${encodeURIComponent(cookie)}`, secret)).toBe(true);
    expect(await verifySessionCookie(`scout_sb_session=${encodeURIComponent(cookie)}tampered`, secret)).toBe(false);

    const csrf = await mintCsrfToken(secret, "authorize:client1:state1");
    expect(await verifyCsrfToken(csrf, secret, "authorize:client1:state1")).toBe(true);
    expect(await verifyCsrfToken(csrf, secret, "authorize:client1:other")).toBe(false);

    expect(defaultAgentId("Claude")).toBe("claude-web");
    expect(defaultAgentId("Grok Bot")).toBe("grok-bot");
    expect(defaultAgentId("ChatGPT")).toBe("chatgpt");
    expect(defaultAgentId("!!!")).toBe("scout-client");
  });
});

describe("BYO Cloudflare Switchboard Worker + Durable Object", () => {
  test("full MCP roundtrip, encryption at rest, webhooks, SSE resources, and Rooms UI auth", async () => {
    const storage = new FakeStorage();
    const pendingWaits: Promise<unknown>[] = [];
    const deliveredHooks: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
    const secret = "my-private-cloudflare-passphrase-2026";

    const env: any = {
      SCOUT_OPERATOR_SECRET: secret,
      __testPostWebhook: async (url: string, body: string, headers: Record<string, string>) => {
        deliveredHooks.push({ url, body, headers });
        return { status: 200 };
      },
      SWITCHBOARD: {
        idFromName: (name: string) => name,
        get: () => doObj,
      },
      OAUTH_KV: {
        get: async () => null,
        put: async () => {},
        delete: async () => {},
        list: async () => ({ keys: [], list_complete: true }),
      },
    };
    const doObj = new SwitchboardDurableObject({ storage, waitUntil: (p) => pendingWaits.push(p) }, env);

    // 1. Connect guide + OAuth discovery advertise this Worker's exact origin
    const guideRes = await worker.fetch(
      new Request("https://scout-switchboard.alice.workers.dev/", { headers: { accept: "text/html" } }),
      env,
      {} as any,
    );
    expect(guideRes.status).toBe(200);
    const guideHtml = await guideRes.text();
    expect(guideHtml).toContain("https://scout-switchboard.alice.workers.dev");
    expect(guideHtml).toContain("@claude-web");
    expect(guideHtml).toContain("@grok-bot");

    const metaRes = await worker.fetch(
      new Request("https://scout-switchboard.alice.workers.dev/.well-known/oauth-authorization-server"),
      env,
      {} as any,
    );
    expect(metaRes.status).toBe(200);
    const meta = await metaRes.json() as any;
    expect(meta.issuer).toBe("https://scout-switchboard.alice.workers.dev");
    expect(meta.registration_endpoint).toBe("https://scout-switchboard.alice.workers.dev/oauth/register");

    // 2. Grok Bot subscribes a signed webhook (SSRF rejected first)
    const ssrf = await callTool(doObj, "grok-bot", "Grok Bot", "notifications_subscribe", { url: "https://127.0.0.1/hook" });
    expect(ssrf.isError).toBe(true);

    const sub = await callTool(doObj, "grok-bot", "Grok Bot", "notifications_subscribe", {
      url: "https://routines.grok.example/scout",
      events: ["ask.received", "flight.completed"],
    });
    expect(sub.isError).toBe(false);
    expect(sub.data.secret).toMatch(/^whsec_/);

    // 3. Claude renames itself & subscribes to scout://rooms/general over SSE
    const renamed = await callTool(doObj, "claude", "Claude", "identity_rename", { name: "claude-web", displayName: "Claude (web)" });
    expect(renamed.data.handle).toBe("@claude-web");

    const sseRes = await doObj.fetch(new Request("https://switchboard.internal/internal/mcp", {
      method: "GET",
      headers: { accept: "text/event-stream", "x-scout-agent": "claude" },
    }));
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain(": connected");

    await mcpCall(doObj, "claude", "Claude", {
      jsonrpc: "2.0",
      id: "rs-1",
      method: "resources/subscribe",
      params: { uri: "scout://rooms/general" },
    });

    // 4. Self-ask is rejected; Grok Bot asks @claude-web -> SSE fires + raw DO storage is AES-256-GCM encrypted
    const selfAsk = await callTool(doObj, "grok-bot", "Grok Bot", "ask", { to: "@grok-bot", body: "echo" });
    expect(selfAsk.isError).toBe(true);
    expect(selfAsk.data.error).toBe("self_ask_rejected");

    const ask = await callTool(doObj, "grok-bot", "Grok Bot", "ask", {
      to: "@claude-web",
      body: "Private board secret message 42",
      wait: true,
    });
    expect(ask.isError).toBe(false);
    expect(ask.data.waitStatus).toBe("not_supported_in_cloud");
    const ref = ask.data.ref as string;

    // Verify raw DO storage contains encrypted envelope and ZERO plaintext
    const rawStored = storage.store.get("cloud_switchboard:v1") as any;
    expect(rawStored.enc).toBe("aes-256-gcm");
    expect(JSON.stringify(rawStored)).not.toContain("Private board secret message 42");

    const sseText = decoder.decode((await reader.read()).value) + decoder.decode((await reader.read()).value);
    expect(sseText).toContain("notifications/resources/updated");
    await reader.cancel();

    // 5. Claude replies -> Grok Bot receives HMAC-SHA256 signed flight.completed webhook!
    const reply = await callTool(doObj, "claude", "Claude", "reply", { ref, body: "Received loud and clear." });
    expect(reply.isError).toBe(false);
    await Promise.all(pendingWaits);

    expect(deliveredHooks).toHaveLength(1);
    const hook = deliveredHooks[0]!;
    expect(hook.headers["x-scout-event"]).toBe("flight.completed");
    const expectedSig = await signStandardWebhook(
      hook.headers["webhook-id"]!,
      Number(hook.headers["webhook-timestamp"]),
      hook.body,
      sub.data.secret,
    );
    expect(hook.headers["webhook-signature"]).toBe(expectedSig);

    // 6. Operator /rooms UI requires passphrase sign-in, enforces same-origin CSRF, and can inspect/clear
    const unauthRooms = await worker.fetch(new Request("https://scout-switchboard.alice.workers.dev/rooms"), env, {} as any);
    expect(unauthRooms.status).toBe(302);
    expect(unauthRooms.headers.get("location")).toContain("/login");

    const loginForm = new URLSearchParams({ secret, return_to: "/rooms" });
    const loginRes = await worker.fetch(new Request("https://scout-switchboard.alice.workers.dev/login", {
      method: "POST",
      headers: { origin: "https://scout-switchboard.alice.workers.dev", "content-type": "application/x-www-form-urlencoded" },
      body: loginForm,
    }), env, {} as any);
    expect(loginRes.status).toBe(302);
    const sessionCookie = /scout_sb_session=([^;]+)/.exec(loginRes.headers.get("set-cookie") ?? "")?.[1];
    expect(sessionCookie).toBeTruthy();

    const apiRes = await worker.fetch(new Request("https://scout-switchboard.alice.workers.dev/api/switchboard", {
      headers: { cookie: `scout_sb_session=${sessionCookie}` },
    }), env, {} as any);
    expect(apiRes.status).toBe(200);
    const snap = await apiRes.json() as any;
    expect(snap.encryptedAtRest).toBe(true);
    expect(snap.messages).toHaveLength(2);

    const evilPost = await worker.fetch(new Request("https://scout-switchboard.alice.workers.dev/api/switchboard/clear", {
      method: "POST",
      headers: {
        cookie: `scout_sb_session=${sessionCookie}`,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({ room: "general" }),
    }), env, {} as any);
    expect(evilPost.status).toBe(403);

    const clearRes = await worker.fetch(new Request("https://scout-switchboard.alice.workers.dev/api/switchboard/clear", {
      method: "POST",
      headers: {
        cookie: `scout_sb_session=${sessionCookie}`,
        origin: "https://scout-switchboard.alice.workers.dev",
        "content-type": "application/json",
      },
      body: JSON.stringify({ room: "general" }),
    }), env, {} as any);
    expect(clearRes.status).toBe(200);
    expect(((await clearRes.json()) as any).clearedMessages).toBe(2);
  });
});
