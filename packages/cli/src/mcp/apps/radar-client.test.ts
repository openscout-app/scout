import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const page = readFileSync(new URL("./html/radar.html", import.meta.url), "utf8");
const script = page.match(/<script type="module">([\s\S]+?)<\/script>/u)![1]!;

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

test("inline Session Peek wraps long scope values inside the expanded card", async () => {
  const card = await radarCard();
  const goal = "Keep the same task and conversation when a worker is interrupted. ".repeat(4).trim();
  const file = `${"component".repeat(24)}.ts`;
  const html = await card.result({
    content: [],
    structuredContent: {
      schema: "scout.session-brief/v1",
      identity: { nodeId: "local", harness: "claude", nativeSessionId: "s-long" },
      title: "Check handoff",
      goal, latestIntent: "Checking the receipt.",
      workspace: { changedCount: 1, dirtyFiles: [file] },
      recentActions: [],
    },
  });
  expect(html).toContain('class="l-detail r-well"');
  expect(html).toContain(`<span>${goal}</span><span>Goal</span>`);
  expect(html).toContain(`<span>1 file changed (${file})</span><span>Files</span>`);
  // Check the shipped stylesheet too. The bundle prunes selectors per card.
  const css = page.match(/<style>([\s\S]+?)<\/style>/u)![1]!;
  const value = css.match(/\.r-well \.l-lists li>:first-child\{([^}]*)\}/u)?.[1] ?? "";
  expect(value).toContain("white-space:normal");
  expect(value).toContain("overflow-wrap:anywhere");
  expect(css).toMatch(/\.r-well\{[^}]*grid-template-columns:minmax\(0,1fr\)/u);
  expect(css).toMatch(/\.r-title\{[^}]*white-space:nowrap/u);
});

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

test("Radar surfaces recent sessions, renders harness and branch provenance, and switches Local / Fleet / Hosts modes inline", async () => {
  const now = Date.now();
  const card = await radarCard((params) => {
    if (params.name === "scout_radar_snapshot" && params.arguments?.mode === "fleet") {
      return {
        content: [],
        structuredContent: {
          mode: "fleet",
          machines: [{ host: "studio-box", local: true }, { host: "build-box", local: false }],
          waitingOnOperator: [],
          workingNow: [
            {
              identity: { nodeId: "build-node", harness: "antigravity", nativeSessionId: "s-fleet" },
              host: "build-box",
              local: false,
              title: "Audit MCP layout geometry",
              repoName: "scout",
              branch: "fix/radar",
              headline: "Checking CSS containers",
              activity: { state: "working", lastActivityAt: now - 10_000 },
            },
          ],
          recentlyFinished: [
            {
              session: {
                identity: { nodeId: "studio-node", harness: "codex", nativeSessionId: "s-recent" },
                host: "studio-box",
                local: true,
                title: "Tighten session list alignment",
                repoName: "scout",
                branch: "main",
                activity: { state: "idle", lastActivityAt: now - 300_000 },
              },
            },
          ],
        },
      };
    }
    if (params.name === "scout_radar_snapshot" && params.arguments?.mode === "hosts") {
      return {
        content: [],
        structuredContent: {
          mode: "hosts",
          machines: [
            { host: "studio-box", local: true, reach: "answering", activity: { working: 0, liveSessions: 1 }, projects: { total: 2 } },
            { host: "build-box", local: false, reach: "answering", activity: { working: 1, liveSessions: 2 }, projects: { total: 4 } },
          ],
        },
      };
    }
    return { content: [], structuredContent: {} };
  });

  // Initial local snapshot with only recent/idle sessions (0 working) still renders the recent session row instead of hiding it.
  const initial = await card.result({
    content: [{ type: "text", text: "Radar" }],
    structuredContent: {
      nodeId: "studio-node",
      totalMatched: 1,
      sessions: [
        {
          identity: { nodeId: "studio-node", harness: "codex", nativeSessionId: "s-idle" },
          title: "Tighten session list alignment",
          repoName: "scout",
          branch: "main",
          activity: { state: "idle", lastActivityAt: now - 180_000 },
        },
      ],
    },
    _meta: { "openscout/web": "http://127.0.0.1:43120" },
  });

  expect(initial).toContain("1 recent session");
  expect(initial).toContain("Tighten session list alignment");
  expect(initial).toContain("Codex · scout <code>@main</code>");
  expect(initial).toContain('data-key="mode:fleet"');

  // Switch inline to Fleet without an LLM round-trip.
  const fleetHtml = await card.click("mode:fleet");
  expect(card.calls[0]).toMatchObject({ name: "scout_radar_snapshot", arguments: { mode: "fleet" } });
  expect(fleetHtml).toContain("1 working — 1 idle · 2 machines");
  expect(fleetHtml).toContain("Audit MCP layout geometry");
  expect(fleetHtml).toContain("Antigravity · scout <code>@fix/radar</code> · build-box");
  expect(fleetHtml).toContain("Recent");

  // Switch inline to Hosts.
  const hostsHtml = await card.click("mode:hosts");
  expect(card.calls[1]).toMatchObject({ name: "scout_radar_snapshot", arguments: { mode: "hosts" } });
  expect(hostsHtml).toContain("2 of 2 machines answering");
  expect(hostsHtml).toContain("1 working · 2 sessions");
});

test("Radar hides Fleet and Hosts scope switcher when running in runtime-free local sweep mode", async () => {
  const card = await radarCard();
  const swept = await card.result({
    content: [{ type: "text", text: "Sweep" }],
    structuredContent: {
      nodeId: "local",
      totalMatched: 1,
      sessions: [
        {
          identity: { nodeId: "local", harness: "claude", nativeSessionId: "s-sweep" },
          title: "Offline sweep session",
          repoName: "payments",
          branch: "main",
          activity: { state: "working", lastActivityAt: Date.now() - 15_000 },
        },
      ],
    },
    _meta: { "openscout/sweep": { open: 0, read: "Read on this machine without the Scout runtime." } },
  });

  expect(swept).toContain("Offline sweep session");
  expect(swept).not.toContain('data-key="mode:fleet"');
  expect(swept).not.toContain('data-key="mode:hosts"');
});
