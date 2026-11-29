import { describe, expect, test } from "bun:test";

import { isAntigravityFolderTrusted } from "./antigravity-folder-trust.js";
import {
  antigravityScoutWorkerAgent,
  antigravityVersionSupportsTmux,
  compareAntigravityVersions,
  readAntigravityVersion,
} from "./antigravity-cli.js";
import { resolveCardlessSessionSpawnTarget } from "./broker-cardless-session.js";
import {
  antigravityPaneTailShowsReadyComposer,
  buildTmuxDispatchStrategy,
  pacedTmuxDelivery,
  tmuxPaneTailBlockingHarnessDialog,
  tmuxPaneTailLooksIdle,
  tmuxPaneTailShowsReadyComposer,
} from "./local-agents.js";
import { parseTmuxPermission } from "./tmux-permission.js";

// Screens captured from Antigravity CLI 1.5.20 in a 120x40 tmux pane, 2026-11-29.
const RULE = "─".repeat(120);
const BANNER = [
  "      ▄▀▀▄        Antigravity CLI 1.5.20",
  "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)",
  "  ▄▀▀      ▀▀▄",
  "─".repeat(60),
];
const BOOTSTRAP = "> You are a Scout agent. Reply to every ask with the scout reply tool.";
const screen = (...lines: string[]) => [...BANNER, ...lines].join("\n");

const READY = screen(BOOTSTRAP, "  Understood.", RULE, ">", RULE,
  "? for shortcuts                                                                              auto · Gemini 4 Neon · high");
const TYPED = screen(BOOTSTRAP, "  Understood.", RULE, "> Reply with only the word pong.", RULE,
  "? for shortcuts                                                                              auto · Gemini 4 Neon · high");
const WORKING = screen(BOOTSTRAP, "> Reply with only the word pong.", "⡿  Generating...", RULE, ">", RULE,
  "esc to cancel                                                                                auto · Gemini 4 Neon · high");
const DONE_AFTER_TOOL = screen(BOOTSTRAP, "● Bash(curl -sI https://example.com) (ctrl+o to expand)", "", "  HTTP/2 200", "",
  RULE, ">", RULE,
  "? for shortcuts                                                                              auto · Gemini 4 Neon · high");
const FRESH = screen(RULE, ">", RULE,
  "? for shortcuts                                                                              auto · Gemini 4 Neon · high");
const TRUST = [
  "Accessing workspace:",
  "",
  "/Users/art/dev/alpha",
  "",
  "Do you trust the contents of this project?",
  "",
  "Antigravity CLI requires permission to read, edit, and execute files here.",
  "",
  "> Yes, I trust this folder",
  "  No, exit",
  "",
  "  ↑/↓ Navigate · enter Confirm",
  "                                                                                             auto · Gemini 4 Neon · high",
].join("\n");
// The menu fixture recorded in agent-sessions' permission-menu.test.ts (1.5.19).
const CURL_MENU = [
  "● Ran (curl -sI https://example.com) (ctrl+o to expand)",
  "Command",
  "────────────────────────────────────────",
  "Requesting permission for:",
  "   curl -sI https://example.com",
  "Run this command?",
  "> 1. Yes, run command",
  "  2. Yes, and always allow in this conversation for commands that start with 'curl -sI https://example.com'",
  "  3. Yes, and always allow for commands that start with 'curl -sI https://example.com' (Persist to settings.json)",
  "  4. No, cancel",
  "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
  "esc to cancel                                                    accept-edits · Gemini 4 Neon · high",
].join("\n");

describe("Antigravity CLI in tmux", () => {
  test("is ready at an idle composer, with no opening turn needed", () => {
    expect(antigravityPaneTailShowsReadyComposer(READY)).toBe(true);
    expect(antigravityPaneTailShowsReadyComposer(DONE_AFTER_TOOL)).toBe(true);
    expect(antigravityPaneTailShowsReadyComposer(FRESH)).toBe(true);
    expect(antigravityPaneTailShowsReadyComposer(WORKING)).toBe(false);
    expect(antigravityPaneTailShowsReadyComposer(TRUST)).toBe(false);
  });

  test("a prompt counts as submitted once the composer no longer holds it", () => {
    const strategy = buildTmuxDispatchStrategy("antigravity", "Reply with only the word pong.");
    expect(strategy.submit).toEqual(["Enter"]);
    expect(strategy.verify(TYPED)).toBe(false);
    expect(strategy.verify(WORKING)).toBe(true);
  });

  test("a quoted > line without a rule above it is not a composer", () => {
    const claude = ["⏺ Here is the quote:", "> not a composer", "", "❯ ", "─".repeat(40), "  ? for shortcuts"].join("\n");
    expect(tmuxPaneTailShowsReadyComposer(claude)).toBe(true);
  });

  test("the trust dialog blocks with Antigravity's own instructions", () => {
    expect(tmuxPaneTailBlockingHarnessDialog(TRUST)).toContain("Antigravity CLI is waiting on its folder-trust prompt for /Users/art/dev/alpha");
    expect(tmuxPaneTailBlockingHarnessDialog(TRUST)).toContain("`agy`");
  });

  test("the trust dialog is answerable as a project grant or a deny", () => {
    const parsed = parseTmuxPermission(TRUST, "/Users/art/dev/alpha");
    expect(parsed?.keys).toEqual({ project: ["Enter"], deny: ["Down", "Enter"] });
    expect(parsed?.labels).toEqual({ project: "Yes, I trust this folder", deny: "No, exit" });
  });

  test("the tool menu offers run-once and deny by digit, never the settings.json grant", () => {
    const parsed = parseTmuxPermission(CURL_MENU, "/Users/art/dev/alpha");
    expect(parsed?.keys).toEqual({ once: ["1"], deny: ["4"] });
    // The buttons carry Antigravity's own words, as Zed shows them over ACP.
    expect(parsed?.labels).toEqual({ once: "Yes, run command", deny: "No, cancel" });
    expect(parsed?.text).toContain("curl -sI https://example.com");
  });

  test("an answered menu is no longer a prompt", () => {
    expect(parseTmuxPermission(READY)).toBeNull();
  });
});

describe("pacing asks into a tmux session", () => {
  const IDLE = READY;
  const isIdle = (tail: string) => tmuxPaneTailLooksIdle("antigravity", tail);
  function clock() {
    let t = 0;
    const waits: number[] = [];
    return { waits, now: () => t, sleep: async (ms: number) => { waits.push(ms); t += ms; } };
  }

  test("waits for a still, idle screen before typing", async () => {
    const c = clock();
    const screens = [WORKING, IDLE, IDLE];
    let typedAt = -1;
    await pacedTmuxDelivery("pace-quiet", async () => { typedAt = c.now(); }, {
      gapMs: 0, quietMs: 5_000, isIdle, capture: async () => screens.shift() ?? IDLE, sleep: c.sleep, now: c.now,
    });
    expect(typedAt).toBe(10_000);
  });

  test("an idle screen that redraws on its own still counts as settled", async () => {
    // Observed live: agy rotates tips under an idle composer, so screens never match exactly.
    const c = clock();
    const tip = (text: string) => IDLE.replace("  Understood.", `  Understood.\n└ Tip: ${text}`);
    const screens = [tip("Press shift+tab to cycle modes."), tip("Press ctrl+g to open an external editor.")];
    let typedAt = -1;
    await pacedTmuxDelivery("pace-tips", async () => { typedAt = c.now(); }, {
      gapMs: 0, quietMs: 5_000, isIdle, capture: async () => screens.shift() ?? IDLE, sleep: c.sleep, now: c.now,
    });
    expect(typedAt).toBe(5_000);
  });

  test("a finished tool line left on screen does not read as busy", async () => {
    // Observed live: "● Read(...)" and startup notices stay drawn under an idle agy.
    const c = clock();
    let typedAt = -1;
    await pacedTmuxDelivery("pace-done", async () => { typedAt = c.now(); }, {
      gapMs: 0, quietMs: 5_000, isIdle, capture: async () => DONE_AFTER_TOOL, sleep: c.sleep, now: c.now,
    });
    expect(typedAt).toBe(5_000);
  });

  test("two asks never land in a burst", async () => {
    const c = clock();
    const typed: number[] = [];
    const opts = { gapMs: 20_000, quietMs: 0, capture: async () => IDLE, sleep: c.sleep, now: c.now };
    await Promise.all([
      pacedTmuxDelivery("pace-burst", async () => { typed.push(c.now()); }, opts),
      pacedTmuxDelivery("pace-burst", async () => { typed.push(c.now()); }, opts),
    ]);
    expect(typed).toEqual([0, 20_000]);
  });
});

describe("choosing tmux or ACP for a cardless Antigravity ask", () => {
  const trusted = () => true;
  const untrusted = () => false;
  const current = () => "1.5.20";

  test("ACP on an agy older than the screens the tmux driver knows", () => {
    expect(resolveCardlessSessionSpawnTarget("agy", { cwd: "/repo", isAntigravityFolderTrusted: trusted, antigravityVersion: () => "1.4.2" }).transport)
      .toBe("antigravity_acp");
    expect(resolveCardlessSessionSpawnTarget("agy", { cwd: "/repo", isAntigravityFolderTrusted: trusted, antigravityVersion: () => null }).transport)
      .toBe("tmux");
  });

  test("tmux by default in a trusted folder", () => {
    expect(resolveCardlessSessionSpawnTarget("agy", { cwd: "/repo", isAntigravityFolderTrusted: trusted, antigravityVersion: current }))
      .toEqual({ harness: "antigravity", transport: "tmux" });
  });

  test("ACP in a folder Antigravity has not trusted, so no dialog blocks the ask", () => {
    expect(resolveCardlessSessionSpawnTarget("antigravity", { cwd: "/repo", isAntigravityFolderTrusted: untrusted, antigravityVersion: current }))
      .toEqual({ harness: "antigravity", transport: "antigravity_acp" });
  });

  test("OPENSCOUT_ANTIGRAVITY_TRANSPORT picks either one for the host", () => {
    expect(resolveCardlessSessionSpawnTarget("agy", { antigravityTransport: "antigravity_acp", cwd: "/repo", isAntigravityFolderTrusted: trusted, antigravityVersion: current }).transport)
      .toBe("antigravity_acp");
    expect(resolveCardlessSessionSpawnTarget("agy", { antigravityTransport: "tmux", cwd: "/repo", isAntigravityFolderTrusted: untrusted, antigravityVersion: current }).transport)
      .toBe("tmux");
  });

  test("Claude's override does not move Antigravity, and the reverse", () => {
    expect(resolveCardlessSessionSpawnTarget("agy", { claudeTransport: "claude_stream_json", cwd: "/repo", isAntigravityFolderTrusted: trusted, antigravityVersion: current }).transport)
      .toBe("tmux");
    expect(resolveCardlessSessionSpawnTarget("claude", { antigravityTransport: "antigravity_acp", cwd: "/repo", isClaudeFolderTrusted: trusted }).transport)
      .toBe("tmux");
  });
});

describe("isAntigravityFolderTrusted", () => {
  const settings = (trustedWorkspaces: unknown) => () => JSON.stringify({ trustedWorkspaces });

  test("only the trusted folder itself counts, not the folders inside it", () => {
    // Observed live: with ~/dev/openscout trusted, agy 1.5.20 still asked about a folder inside it.
    const readSettings = settings(["/Users/art/dev/openscout"]);
    expect(isAntigravityFolderTrusted("/Users/art/dev/openscout", { readSettings })).toBe(true);
    expect(isAntigravityFolderTrusted("/Users/art/dev/openscout/scout", { readSettings })).toBe(false);
    expect(isAntigravityFolderTrusted("/Users/art/dev/openscout-other", { readSettings })).toBe(false);
  });

  test("unreadable or malformed settings mean not trusted", () => {
    expect(isAntigravityFolderTrusted("/repo", { readSettings: () => { throw new Error("missing"); } })).toBe(false);
    expect(isAntigravityFolderTrusted("/repo", { readSettings: settings("not-a-list") })).toBe(false);
  });
});

describe("agy's own channels", () => {
  const home = "/home/a";
  const plugin = `${home}/.gemini/config/plugins/scout/agents/scout-worker.md`;
  const files = (...paths: string[]) => (path: string) => paths.includes(path);
  const plugins = () => ["scout"];

  test("starts with the plugin's scout-worker agent only while the plugin is enabled", () => {
    const enabled = () => "Installed plugins:\n- scout (enabled, 0.1.0)\n";
    const disabled = () => "Installed plugins:\n- scout (disabled, 0.1.0)\n";
    expect(antigravityScoutWorkerAgent("/repo", { home, exists: files(plugin), listDirectory: plugins, run: enabled })).toBe("scout-worker");
    expect(antigravityScoutWorkerAgent("/repo", { home, exists: files(plugin), listDirectory: plugins, run: disabled })).toBeNull();
    expect(antigravityScoutWorkerAgent("/repo", { home, exists: files(), listDirectory: plugins, run: enabled })).toBeNull();
  });

  test("a workspace or user agent needs no plugin", () => {
    const never = () => { throw new Error("no agy call expected"); };
    expect(antigravityScoutWorkerAgent("/repo", { home, exists: files("/repo/.agents/agents/scout-worker.md"), run: never })).toBe("scout-worker");
    expect(antigravityScoutWorkerAgent("/repo", { home, exists: files(`${home}/.gemini/config/agents/scout-worker/agent.md`), run: never })).toBe("scout-worker");
  });

  test("reads the version and compares it numerically", () => {
    expect(readAntigravityVersion("agy", () => "1.5.20\n")).toBe("1.5.20");
    expect(readAntigravityVersion("agy", () => null)).toBeNull();
    expect(compareAntigravityVersions("1.5.9", "1.5.19")).toBe(-1);
    expect(antigravityVersionSupportsTmux("1.5.19")).toBe(true);
    expect(antigravityVersionSupportsTmux("1.6.0")).toBe(true);
    expect(antigravityVersionSupportsTmux("1.5.18")).toBe(false);
  });
});
