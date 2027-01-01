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

const css = page.match(/<style>([\s\S]+?)<\/style>/u)![1]!;
const MINUTE = 60_000;
/** A synthetic brief of a session that Scout resumed with a new ask. */
const resumed = (over: object = {}) => {
  const at = Date.now() - 12 * MINUTE, tree = "~/dev/example-worktrees/app/fix-handoff-retry";
  return {
    schema: "scout.session-brief/v1",
    identity: { nodeId: "local", harness: "claude", nativeSessionId: "s-example" },
    title: "⌖ Fix Example Fix Example Sample Host (@sample) → sample-agent (@sess…",
    cwd: tree.replace("~", "/Users/sample"),
    goal: "⌖ Fix Example Fix Example Sample Host (@sample) → sample-agent (@session-example) · ask:abc123 › Take the lead on the case from Scout #1234. delive…",
    latestIntent: "I'm checking that a retried handoff keeps the same receipt, then I'll rerun the tests. The `retry` path already passes, so what remains is a worker that stops between accept and reply.",
    activity: { state: "working", lastActivityAt: at },
    workspace: { repoName: "fix-handoff-retry", branch: "fix/handoff-retry", changedCount: 3, dirtyFiles: ["src/accept/index.ts", "src/reply/index.ts", "src/receipt.ts"] },
    recentActions: [
      { kind: "tool_call", tool: "Read", target: `~/.example/blobs/named/sha256-${"0123456789abcdef".repeat(3)}/1.png`, status: "completed", at },
      { kind: "command", tool: "Bash", target: `git -C ${tree} grep -n "receipt" -- src`, status: "completed", at },
      { kind: "command", tool: "Bash", target: `git -C ${tree} status --short`, status: "completed", at },
    ],
    ...over,
  };
};
const peek = async (over: object = {}) => {
  const card = await radarCard();
  return { card, html: await card.result({ content: [], structuredContent: resumed(over), _meta: { "openscout/web": "http://127.0.0.1:43120" } }) };
};

test("Session Peek leads with the current work and keeps routing and commands out of the way", async () => {
  const { card, html } = await peek();
  expect(html).toContain(">Take the lead on the case from Scout #1234.</h3>");
  expect(html).toContain('<p class="sb-now">I\'m checking that a retried handoff keeps the same receipt, then I\'ll rerun the tests.</p>');
  expect(html).toContain("The <code>retry</code> path already passes");
  expect(html).toContain("12m ago");
  // The worktree is named after its branch: one place, stated once.
  expect(html.match(/handoff-retry/gu)).toHaveLength(1);
  expect(html).not.toMatch(/⌖|ask:abc123|delive|@sample/u);
  // Closed, technical activity is one line of counts.
  expect(html).toContain("<span>3 recent steps · 3 files changed</span>");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toMatch(/git |receipt\.ts|1\.png/u);

  const open = await card.click("detail");
  expect(open).toContain('aria-expanded="true"');
  expect(open).toContain("<code>git grep -n &quot;receipt&quot; -- src</code>");
  expect(open).toContain("<code>git status --short</code>");
  expect(open).toContain("<code>…/1.png</code>");
  expect(open.indexOf("git status")).toBeLessThan(open.indexOf("git grep"));
  // Files that share a name keep the folder that tells them apart.
  expect(open).toMatch(/>accept\/index\.ts<.+>reply\/index\.ts<.+>receipt\.ts</u);
  // One burst of steps shows its age once.
  expect(open.match(/<time>12m<\/time>/gu)).toHaveLength(1);
  expect(await card.click("detail")).toBe(html);
});

test("Session Peek keeps a clean ask in view and wraps long text and tokens", async () => {
  const goal = "Keep the same task and conversation when a worker is interrupted. ".repeat(4).trim();
  const file = `${"component".repeat(24)}.ts`;
  const { card, html } = await peek({ title: "Check handoff", goal, latestIntent: "Checking the receipt.", workspace: { repoName: "app", branch: "main", changedCount: 1, dirtyFiles: [file] } });
  expect(html).toContain(">Check handoff</h3>");
  expect(html).toContain('app <code>@main</code>');
  expect(html).toContain(`<dt>First ask</dt><dd class="sb-clamp">${goal}</dd>`);
  const open = await card.click("detail");
  expect(open).toContain(`<dt>First ask</dt><dd>${goal}</dd>`);
  expect(open).toContain(`>${file}</code>`);
  // Check the shipped stylesheet too. The bundle prunes selectors per card.
  expect(css).toMatch(/\.sb-body\{[^}]*overflow-wrap:anywhere/u);
  expect(css).toMatch(/\.sb-title\{[^}]*overflow-wrap:anywhere/u);
  expect(css).toMatch(/\.sb-facts>:is\(div,li\)\{[^}]*minmax\(0,1fr\)/u);
  expect(css).toMatch(/\.r-title\{[^}]*white-space:nowrap/u);
});

test("Session Peek shows what an update adds to the title it opens with", async () => {
  const { html } = await peek({ title: "Repair the search index", latestIntent: "Repair the search index. I found a blocker in the index." });
  expect(html).toContain('<p class="sb-now">I found a blocker in the index.</p>');
  const cutShort = await peek({ title: "⌖ Sample Host (@sample) → sample-agent (@s) · ask:abc123 › Take the lead on the case fr…" });
  expect(cutShort.html).toContain(">Take the lead on the case from Scout #1234.</h3>");
});

test("Session Peek asks only for local review and keeps the card open", async () => {
  const card = await radarCard(() => ({ content: [], structuredContent: { opened: true } }));
  const html = await card.result({ content: [], structuredContent: resumed({ activity: { state: "waiting_for_approval" } }) });
  expect(html).toContain("Review permission");
  expect(await card.click("review")).toContain("Confirmation requested");
  expect(card.calls).toHaveLength(1);
  expect(card.calls[0].name).toBe("scout_permission_review");
  expect(card.calls[0].arguments).toEqual({ sessionId: "s-example" });
  expect(card.links).toEqual([]);
  expect((await peek()).html).not.toContain("Review permission");
});

test("Session Peek puts what it waits for first, in the runtime's exact words", async () => {
  const { card, html } = await peek({
    title: "Ship the release", goal: null, latestIntent: "The build is ready.",
    blockers: ["Awaiting approval for Bash: list **/*.ts and [sample](local)\n<b>`rm` /Users/sample/dev/example/long/a.json</b>", "Awaiting approval for Write: keep **/*.md\nand [notes](local)"],
    activity: { state: "waiting_for_approval", lastActivityAt: Date.now() },
  });
  expect(html).toContain("Waiting on you");
  expect(html).toContain('<div class="sb-ask"><b>Approve Bash?</b><p class="sb-exact">list **/*.ts and [sample](local)\n&lt;b&gt;`rm` /Users/sample/dev/example/long/a.json&lt;/b&gt;</p></div><p class="sb-rest sb-clamp">The build is ready.</p>');
  expect(html).toContain("<span>1 more request · ");
  expect(await card.click("detail")).toContain('<dt>Also</dt><dd><span class="sb-exact"><span class="sb-quiet">Approve Write?</span> keep **/*.md\nand [notes](local)</span></dd>');
  expect(css).toMatch(/\.sb-exact\{[^}]*white-space:pre-wrap/u);

  const failed = await peek({ title: "Ship the release", latestIntent: "Rerunning the suite.", blockers: ["Failed Bash (exit 1): bun test"], activity: { state: "errored" } });
  expect(failed.html).toContain('<div class="sb-ask sb-bad"><b>Bash failed, exit 1</b><p class="sb-exact">bun test</p></div><p class="sb-now">Rerunning the suite.</p>');
  // A session that moved past a failed step is not in alarm.
  const working = await peek({ blockers: ["Failed Bash (exit 1): bun test"] });
  expect(working.html).not.toContain("sb-ask");
});

test("Session Peek says what is redacted or missing instead of filling it in", async () => {
  const step = { kind: "command", tool: "Bash", target: "[redacted]", status: "completed" };
  const { html } = await peek({
    title: "⌖ Fix Example Fix Example Sample Host (@sample) → sample-ag…", goal: null, latestIntent: "[redacted]",
    recentActions: [step, step, { kind: "file_change", tool: "Edit", target: "[redacted]", status: "failed" }, { kind: "command", tool: "Bash", target: 'git -C ~/dev/example-worktrees/app/another-one grep -lniE "[redacted]" src', status: "running" }],
  });
  // With no title or words of its own, the session goes by its place and its steps are open.
  expect(html).toContain(">fix/handoff-retry</h3>");
  expect(html).toContain("The latest update is redacted.");
  expect(html).toContain("<span>Running git grep · 3 files changed</span>");
  // The verb already says it runs, so the row does not say it again.
  expect(html).toContain('<span class="sb-verb">Running</span><span><code>git -C …/another-one grep -lniE &quot;[redacted]&quot; src</code></span><span class="sb-when"></span>');
  expect(html).toMatch(/>Edit<.+redacted file.+<b>failed<\/b>/u);
  expect(html).toMatch(/>Ran<.+redacted command.+×2/u);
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
  expect(expanded).toContain('<p class="sb-exact">Deploy to build-mini?</p>');
  expect(expanded).toContain("Waiting for target confirmation.");
  expect(expanded).toContain("1 recent step · 2 files changed");
  // The open row says its state in a word; the detail carries the question once.
  expect(expanded.match(/>Deploy to build-mini\?</gu)).toHaveLength(1);
  const detailed = await card.click("detail");
  expect(detailed).toContain("<code>scout-runtime-update --preview</code>");
  expect(detailed).toMatch(/>a\.ts<.+>b\.ts</u);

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
