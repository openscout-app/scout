import { describe, expect, test } from "bun:test";
import { base64UrlEncode, type SwitchboardEnv } from "../src/auth.js";
import type { BoardActorLike, BoardLike, BoardMessageLike } from "../src/board-adapter.js";
import { handleRequest } from "../src/app.js";

function createFakeBoard(): BoardLike {
  const channels = new Set<string>(["scout/general"]);
  const messages: BoardMessageLike[] = [];
  const replies = new Map<string, BoardMessageLike[]>();
  const actors = new Map<string, BoardActorLike>();
  let seq = 1;

  function makeView(profile: string | null): BoardLike {
    const recordActor = (name: string | null) => {
      if (!name) return;
      actors.set(name, { id: `proj+${name}`, handle: name, profile: name, name });
    };
    return {
      async me() {
        return { actor: "proj", principal: "project:scout-switchboard", profile };
      },
      as(nextProfile: string | null) {
        return makeView(nextProfile);
      },
      async channels(query) {
        const prefix = query?.prefix ?? "";
        const list = [...channels]
          .filter((path) => path.startsWith(prefix))
          .map((path) => ({
            path,
            messages: messages.filter((m) => m.channel === path).length,
          }));
        return { channels: list };
      },
      async createChannel(path) {
        const created = !channels.has(path);
        channels.add(path);
        return { channel: { path, messages: 0 }, created };
      },
      async actors() {
        return [...actors.values()];
      },
      channel(name) {
        return {
          async messages(query) {
            const limit = query?.limit ?? 25;
            return { messages: messages.filter((m) => m.channel === name).slice(-limit) };
          },
        };
      },
      async thread(id) {
        const root = messages.find((m) => m.id === id);
        if (!root) throw new Error(`thread_not_found: ${id}`);
        return { root, replies: replies.get(id) ?? [] };
      },
      async post(channel, input) {
        channels.add(channel);
        recordActor(profile);
        const msg: BoardMessageLike = {
          id: input.id || `msg_${seq++}`,
          channel,
          text: input.text,
          ts: Date.now(),
          author: { id: profile ? `proj+${profile}` : "proj", profile, handle: profile ?? "proj" },
          labels: input.labels ?? {},
        };
        messages.push(msg);
        return msg;
      },
      async reply(id, input) {
        const root = messages.find((m) => m.id === id);
        if (!root) throw new Error(`thread_not_found: ${id}`);
        recordActor(profile);
        const msg: BoardMessageLike = {
          id: `rep_${seq++}`,
          channel: root.channel,
          re: id,
          text: input.text,
          ts: Date.now(),
          author: { id: profile ? `proj+${profile}` : "proj", profile, handle: profile ?? "proj" },
          labels: input.labels ?? {},
        };
        const list = replies.get(id) ?? [];
        list.push(msg);
        replies.set(id, list);
        return msg;
      },
      tasks: {
        async list(query) {
          const prefix = query?.channel ?? "";
          const state = query?.state ?? "open";
          const wantedLabels = query?.label ?? {};
          const matched = messages.filter((m) => {
            if (!m.task) return false;
            if (prefix && !m.channel.startsWith(prefix)) return false;
            if (state === "open" && ["completed", "failed", "canceled"].includes(m.task.state ?? "")) return false;
            for (const [k, v] of Object.entries(wantedLabels)) {
              if (m.labels?.[k] !== v) return false;
            }
            return true;
          });
          return { tasks: matched.slice(0, query?.limit ?? 50) };
        },
        async create(channel, input) {
          channels.add(channel);
          recordActor(profile);
          const task: BoardMessageLike = {
            id: input.id || `tsk_${seq++}`,
            channel,
            text: input.text,
            ts: Date.now(),
            author: { id: profile ? `proj+${profile}` : "proj", profile, handle: profile ?? "proj" },
            labels: input.labels ?? {},
            task: { state: "ready", result: null },
          };
          messages.push(task);
          return { task };
        },
        async claim(taskId) {
          const root = messages.find((m) => m.id === taskId && m.task);
          if (!root || !root.task) throw new Error(`task_not_found: ${taskId}`);
          root.task.state = "claimed";
          return {
            async complete(result) {
              root.task = { state: "completed", result: result ?? "Done" };
              return root;
            },
            async fail(reason) {
              root.task = { state: "failed", reason, result: reason };
              return root;
            },
          };
        },
        async cancel(taskId, reason) {
          const root = messages.find((m) => m.id === taskId && m.task);
          if (!root || !root.task) throw new Error(`task_not_found: ${taskId}`);
          root.task = { state: "canceled", reason };
          return root;
        },
      },
    };
  }

  return makeView(null);
}

const ENV: SwitchboardEnv = {
  SCOUT_OPERATOR_PASSWORD: "correct-horse-battery-staple",
  SCOUT_OAUTH_SECRET: "test-signing-secret-for-unit-tests-only",
  SCOUT_CHANNEL_PREFIX: "scout",
};

async function mintOAuthToken(board: BoardLike, clientName: string, agentId: string): Promise<string> {
  const origin = "https://my-scout.vercel.app";
  const reg = await handleRequest(
    new Request(`${origin}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: clientName, redirect_uris: ["https://claude.ai/callback"] }),
    }),
    ENV,
    () => board,
  );
  expect(reg.status).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };

  const verifier = "v".repeat(48);
  const challenge = base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const authUrl = `${origin}/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent("https://claude.ai/callback")}&response_type=code&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=xyz`;

  const getConsent = await handleRequest(new Request(authUrl, { headers: { accept: "text/html" } }), ENV, () => board);
  expect(getConsent.status).toBe(200);
  const cookie = getConsent.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = cookie.split("=")[1]!;

  const form = new FormData();
  form.set("csrf", csrf);
  form.set("decision", "approve");
  form.set("agent", agentId);
  form.set("password", ENV.SCOUT_OPERATOR_PASSWORD!);

  const approved = await handleRequest(
    new Request(authUrl, { method: "POST", headers: { cookie }, body: form }),
    ENV,
    () => board,
  );
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  expect(code).toStartWith("vba_");

  const tokenRes = await handleRequest(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: "https://claude.ai/callback",
        client_id,
      }),
    }),
    ENV,
    () => board,
  );
  expect(tokenRes.status).toBe(200);
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  expect(access_token).toStartWith("vbt_");
  return access_token;
}

async function callMcp(board: BoardLike, token: string, method: string, params?: Record<string, unknown>) {
  const res = await handleRequest(
    new Request("https://my-scout.vercel.app/api?__path=/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    ENV,
    () => board,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { result: { structuredContent?: Record<string, unknown>; isError?: boolean; tools?: unknown[]; serverInfo?: { name: string } } };
}

describe("Vercel Board Scout Switchboard", () => {
  test("serves OAuth discovery, connect guide, health, and rejects unauthenticated MCP", async () => {
    const board = createFakeBoard();
    const health = await handleRequest(new Request("https://my-scout.vercel.app/api?__path=/health"), ENV, () => board);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, backend: "vercel-board", configured: true });

    const home = await handleRequest(
      new Request("https://my-scout.vercel.app/api?__path=/", { headers: { accept: "text/html" } }),
      ENV,
      () => board,
    );
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("backed by your Vercel Board");

    const prm = await handleRequest(new Request("https://my-scout.vercel.app/.well-known/oauth-protected-resource"), ENV, () => board);
    expect(prm.status).toBe(200);
    expect(await prm.json()).toMatchObject({ resource: "https://my-scout.vercel.app", scopes_supported: ["mcp:core"] });

    const unauth = await handleRequest(
      new Request("https://my-scout.vercel.app/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) }),
      ENV,
      () => board,
    );
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("oauth-protected-resource");
  });

  test("runs full OAuth 2.1 DCR + PKCE flow and cross-bot ask/reply/cancel over Vercel Board", async () => {
    const board = createFakeBoard();
    const claudeToken = await mintOAuthToken(board, "Claude", "claude-web");
    const grokToken = await mintOAuthToken(board, "Grok Bot", "grok-bot");

    const init = await callMcp(board, claudeToken, "initialize", {});
    expect(init.result.serverInfo?.name).toBe("scout");

    const who = await callMcp(board, claudeToken, "tools/call", { name: "whoami", arguments: {} });
    expect(who.result.structuredContent).toMatchObject({
      agentId: "claude-web",
      handle: "@claude-web",
      connection: { mode: "vercel-board", channelPrefix: "scout" },
    });

    // Self-ask is rejected
    const selfAsk = await callMcp(board, claudeToken, "tools/call", {
      name: "ask",
      arguments: { to: "@claude-web", body: "talking to myself" },
    });
    expect(selfAsk.result.isError).toBe(true);
    expect(selfAsk.result.structuredContent?.error).toBe("self_ask_rejected");

    // Claude asks Grok Bot
    const asked = await callMcp(board, claudeToken, "tools/call", {
      name: "ask",
      arguments: { to: "@grok-bot", body: "Say hi from Vercel Board!", room: "#general" },
    });
    expect(asked.result.isError).toBeUndefined();
    const ref = asked.result.structuredContent?.ref as string;
    expect(ref).toBeTruthy();

    // Grok Bot sees it in messages_inbox
    const inbox = await callMcp(board, grokToken, "tools/call", { name: "messages_inbox", arguments: {} });
    expect(inbox.result.structuredContent?.count).toBe(1);
    expect((inbox.result.structuredContent?.asks as Array<{ ref: string }>)[0]?.ref).toBe(ref);

    // Grok Bot replies (claims + completes in one shot)
    const replied = await callMcp(board, grokToken, "tools/call", {
      name: "reply",
      arguments: { ref, body: "Hello back from Grok Bot!" },
    });
    expect(replied.result.structuredContent?.status).toBe("completed");

    // Claude checks invocations_get and reads the reply
    const status = await callMcp(board, claudeToken, "tools/call", {
      name: "invocations_get",
      arguments: { flightId: ref },
    });
    expect(status.result.structuredContent).toMatchObject({
      ref,
      status: "completed",
      reply: "Hello back from Grok Bot!",
      repliedBy: "@grok-bot",
    });

    // #general and general normalize to the exact same channel
    const chHash = await callMcp(board, claudeToken, "tools/call", {
      name: "messages_channel",
      arguments: { channel: "#general", compact: true },
    });
    const chPlain = await callMcp(board, claudeToken, "tools/call", {
      name: "messages_channel",
      arguments: { channel: "general", compact: true },
    });
    expect(chHash.result.structuredContent).toEqual(chPlain.result.structuredContent);

    // Ask + cancel cleanly
    const toCancel = await callMcp(board, claudeToken, "tools/call", {
      name: "ask",
      arguments: { to: "@grok-bot", body: "Actually never mind" },
    });
    const cancelRef = toCancel.result.structuredContent?.ref as string;
    const cancelled = await callMcp(board, claudeToken, "tools/call", {
      name: "ask",
      arguments: { ref: cancelRef, cancel: true },
    });
    expect(cancelled.result.structuredContent?.status).toBe("cancelled");
  });

  test("operator Rooms UI authenticates with password and posts to Board", async () => {
    const board = createFakeBoard();
    const loginForm = new FormData();
    loginForm.set("password", ENV.SCOUT_OPERATOR_PASSWORD!);
    const login = await handleRequest(
      new Request("https://my-scout.vercel.app/rooms/login", { method: "POST", body: loginForm }),
      ENV,
      () => board,
    );
    expect(login.status).toBe(302);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

    const postMsg = await handleRequest(
      new Request("https://my-scout.vercel.app/api/rooms", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ room: "general", body: "Welcome to Vercel Board!" }),
      }),
      ENV,
      () => board,
    );
    expect(postMsg.status).toBe(200);

    const list = await handleRequest(
      new Request("https://my-scout.vercel.app/api/rooms?room=general", { headers: { cookie } }),
      ENV,
      () => board,
    );
    expect(list.status).toBe(200);
    const data = (await list.json()) as { messages: Array<{ body: string }> };
    expect(data.messages.some((m) => m.body === "Welcome to Vercel Board!")).toBe(true);
  });
});
