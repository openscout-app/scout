import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("./html/radar.html", import.meta.url), "utf8").match(/<script type="module">([\s\S]+?)<\/script>/u)![1]!;

async function radarCard(toolHandler?: (params: any) => object) {
  const calls: any[] = [];
  const links: string[] = [];
  const messages: string[] = [];
  let receive!: (event: { source: unknown; data: unknown }) => void;
  const listeners: Record<string, (event: any) => void> = {};
  const root = {
    innerHTML: "",
    addEventListener: (type: string, listener: any) => { listeners[type] = listener; },
    querySelector: () => null,
  };
  const windowStub: any = {
    innerWidth: 700,
    innerHeight: 200,
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    addEventListener: (type: string, listener: typeof receive) => { if (type === "message") receive = listener; },
    removeEventListener() {},
  };
  const send = (message: object) => receive({ source: parent, data: { jsonrpc: "2.0", ...message } });
  const parent = {
    postMessage(message: any) {
      if (message.method === "ui/initialize") {
        queueMicrotask(() => send({ id: message.id, result: { hostCapabilities: { serverTools: {}, openLinks: {}, message: {} } } }));
      }
      if (message.method === "ui/open-link") {
        links.push(message.params.url);
        queueMicrotask(() => send({ id: message.id, result: {} }));
      }
      if (message.method === "ui/message") {
        messages.push(message.params?.content?.[0]?.text ?? "");
        queueMicrotask(() => send({ id: message.id, result: {} }));
      }
      if (message.method === "tools/call") {
        calls.push(message.params);
        const answer = toolHandler ? toolHandler(message.params) : { content: [], structuredContent: {} };
        queueMicrotask(() => send({ id: message.id, result: answer }));
      }
    },
  };
  windowStub.parent = parent;
  runInNewContext(script, {
    window: windowStub,
    URL,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    ResizeObserver: class { observe() {} },
    performance,
    CSS: { escape: String },
    document: {
      documentElement: { style: { setProperty() {} }, setAttribute() {}, getBoundingClientRect: () => ({ height: 120 }) },
      hidden: false,
      activeElement: null,
      getElementById: () => root,
      querySelector: () => null,
      addEventListener() {},
    },
  });
  await Bun.sleep(10);
  return {
    root,
    calls,
    links,
    messages,
    result: async (params: object) => {
      send({ method: "ui/notifications/tool-result", params });
      await Bun.sleep(15);
      return root.innerHTML;
    },
    click: async (key: string) => {
      const target = { dataset: { key }, closest: (selector: string) => (selector === "[data-key]" ? target : null) };
      listeners.click!({ target });
      await Bun.sleep(15);
      return root.innerHTML;
    },
  };
}

test("Radar renders 30px harness coin rows without green dots or live version bricks, and peeks in place on row click", async () => {
  const now = Date.now();
  const card = await radarCard((params) => {
    if (params.name === "scout_session_peek") {
      return {
        content: [],
        structuredContent: {
          schema: "scout.session-brief/v1",
          ok: true,
          identity: { nodeId: "local", harness: "claude", nativeSessionId: "s-wait" },
          title: "Approve production deploy target",
          workspace: { repoName: "scout", branch: "main", changedCount: 2, dirtyFiles: ["a.ts", "b.ts"] },
          goal: "Ship runtime 0.12.0 cleanly.",
          latestIntent: "Waiting for target confirmation.",
          blockers: ["Deploy to build-mini?"],
          recentActions: [{ kind: "tool", tool: "bash", summary: "scout-runtime-update --preview", at: now - 60_000 }],
        },
      };
    }
    return { content: [], structuredContent: {} };
  });

  const html = await card.result({
    content: [{ type: "text", text: "Radar" }],
    structuredContent: {
      nodeId: "local",
      totalMatched: 3,
      sessions: [
        {
          identity: { nodeId: "local", harness: "claude", nativeSessionId: "s-wait" },
          title: "Approve production deploy target",
          repoName: "scout",
          branch: "main",
          approval: "Deploy to build-mini?",
          activity: { state: "waiting_for_approval", lastActivityAt: now - 120_000 },
        },
        {
          identity: { nodeId: "local", harness: "codex", nativeSessionId: "s-run" },
          title: "Verify steer regression suite",
          repoName: "scout",
          headline: "Running tests",
          activity: { state: "working", lastActivityAt: now - 30_000 },
        },
      ],
    },
    _meta: {
      "openscout/web": "http://127.0.0.1:43120",
      "openscout/build": { channel: "live", version: "0.12.0" },
    },
  });

  expect(html).toContain("Waiting on you — 1 working, 1 idle");
  expect(html).toContain("l-coin");
  expect(html).toContain("l-pill");
  expect(html).not.toContain("c-dot");
  expect(html).not.toContain("live · 0.12.0");

  const expanded = await card.click("row:|claude|s-wait");
  expect(card.calls[0]).toMatchObject({ name: "scout_session_peek", arguments: { ref: "local/claude/s-wait" } });
  expect(expanded).toContain("l-detail");
  expect(expanded).toContain("Waiting for target confirmation.");
  expect(expanded).toContain("2 files changed (a.ts, b.ts)");
  expect(expanded).toContain("scout-runtime-update --preview");

  await card.click("open:/sessions/session%3Aclaude%3As-wait");
  expect(card.links).toEqual(["http://127.0.0.1:43120/sessions/session%3Aclaude%3As-wait"]);
});

test("Radar renders hosts view in the same ledger geometry", async () => {
  const card = await radarCard();
  const html = await card.result({
    content: [{ type: "text", text: "Hosts" }],
    structuredContent: {
      machines: [
        { host: "studio-box", local: true, reach: "answering", activity: { working: 2, liveSessions: 4 }, projects: { total: 3 } },
        { host: "edge-box", local: false, reach: "no_answer", error: "Tailscale offline" },
      ],
    },
    _meta: { "openscout/web": "http://127.0.0.1:43120" },
  });

  expect(html).toContain("1 of 2 machines answering");
  expect(html).toContain("2 working · 4 sessions");
  expect(html).toContain("Not answering");
  const opened = await card.click("host:edge-box-1");
  expect(opened).toContain("Tailscale offline");
});
