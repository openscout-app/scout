import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HeldAgentCall } from "../computer-use/agent-connection.js";
import type { ComputerAgentCall } from "../computer-use/index.js";

import {
  ClaudeDesktopDeliveryError,
  claudeDesktopSessionId,
  claudeMainWindowTitles,
  composerKeystrokes,
  deliverToClaudeDesktop,
  parseClaudeDesktopSession,
  type ClaudeDesktopDeps,
  type ClaudeDesktopSessionEntry,
} from "./claude-desktop.js";

const DESKTOP = "local_d81eb783-f192-4152-9e67-6ec1dcd3eb70";
const CLI = "7b372c51-5199-49bb-8b09-fd17156fe0cd";
const TITLE = "Delivery target";
const BODY = "Look at this\n/tmp/blobs/shot.png";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function transcript(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "claude-desktop-"));
  dirs.push(dir);
  const path = join(dir, `${CLI}.jsonl`);
  await writeFile(path, `${JSON.stringify({ type: "assistant", sessionId: CLI, message: { role: "assistant", content: [{ type: "text", text: "ready" }] } })}\n`);
  return path;
}

function userLine(text: string): string {
  return `${JSON.stringify({
    type: "user", sessionId: CLI, uuid: "u-1", timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;
}

type Call = { method: string; params: Record<string, string> };

/**
 * A Scout Computer that shows `shownBefore` until the link opens, then `shownAfter`,
 * and appends the user turn to `path` when Return is pressed.
 */
function fakeComputer(options: {
  path: string;
  shownBefore?: string[];
  shownAfter?: string[];
  consent?: "active" | "pending";
  leaseStatus?: string[];
  accessibility?: "granted" | "denied";
  bundlePath?: string;
  begin?: { ok: boolean; error?: string };
  focus?: { ok: boolean; error?: string };
  recordTurn?: boolean;
}) {
  const calls: Call[] = [];
  let linked = false;
  let statusReads = 0;
  let closed = false;
  let typed = "";
  const window = (title: string) => ({ windowId: 1, title, role: "AXWindow", subrole: "AXStandardWindow" });
  const held: HeldAgentCall = async (method, params = {}) => {
    calls.push({ method, params });
    switch (method) {
      case "drive.begin":
        if (options.begin && !options.begin.ok) return { ok: false, error: options.begin.error };
        return { ok: true, result: { lease: JSON.stringify({ leaseId: "drive_1" }), leaseSecret: "secret", consent: options.consent ?? "active" } };
      case "drive.status": {
        const status = options.leaseStatus?.[Math.min(statusReads++, (options.leaseStatus?.length ?? 1) - 1)];
        const leases = status === "gone" ? [] : [{ leaseId: "drive_1", status: status ?? "driving" }];
        return { ok: true, result: { snapshot: JSON.stringify({ leases }) } };
      }
      case "windows.list": {
        const titles = linked ? options.shownAfter ?? [`${TITLE} — Claude`] : options.shownBefore ?? ["Other session — Claude"];
        return { ok: true, result: { windows: JSON.stringify(titles.map(window)) } };
      }
      case "input.text":
        typed += params.text ?? "";
        return { ok: true, result: { status: "typed" } };
      case "input.key":
        if (params.key === "return" && params.modifiers) typed += "\n";
        if (params.key === "return" && !params.modifiers && options.recordTurn !== false) await appendFile(options.path, userLine(typed));
        return { ok: true, result: { status: "pressed" } };
      case "drive.release":
        return { ok: true, result: {} };
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const token: ComputerAgentCall = async (method, params = {}) => {
    calls.push({ method, params });
    if (method === "permissions.snapshot") {
      return {
        ok: true,
        result: {
          accessibility: options.accessibility ?? "granted",
          ...(options.bundlePath ? { bundlePath: options.bundlePath } : {}),
        },
      };
    }
    if (method !== "composer.focus") throw new Error(`unexpected ${method}`);
    return options.focus ?? { ok: false, error: "The composer changed or lost focus; nothing was submitted." };
  };
  const sessions: ClaudeDesktopSessionEntry[] = [
    { sessionId: DESKTOP, cliSessionId: CLI, title: TITLE, archived: false },
    { sessionId: "local_other", cliSessionId: null, title: "Other session", archived: false },
  ];
  const deps: ClaudeDesktopDeps = {
    computerAgentCall: token,
    openAgentConnection: () => ({ call: held, close: () => { closed = true; } }),
    readDesktopSessions: async () => sessions,
    openLink: async (url) => {
      calls.push({ method: "open", params: { url } });
      linked = true;
    },
    claudeStatus: async () => "idle",
    sleep: async () => {},
    transcriptConfirmMs: 300,
  };
  return { calls, deps, sessions, closed: () => closed };
}

const methods = (calls: Call[]) => calls.map((call) => call.method === "input.key" ? `key:${call.params.modifiers ? `${call.params.modifiers}+` : ""}${call.params.key}` : call.method);

async function refusal(promise: Promise<unknown>): Promise<ClaudeDesktopDeliveryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ClaudeDesktopDeliveryError);
    return error as ClaudeDesktopDeliveryError;
  }
  throw new Error("expected a refusal");
}

describe("claude desktop records", () => {
  test("only a desktop entrypoint with the app's own session id is a desktop session", () => {
    expect(claudeDesktopSessionId({ entrypoint: "claude-desktop", hostSessionId: DESKTOP })).toBe(DESKTOP);
    expect(claudeDesktopSessionId({ entrypoint: "cli", hostSessionId: DESKTOP })).toBeNull();
    expect(claudeDesktopSessionId({ entrypoint: "claude-desktop", hostSessionId: null })).toBeNull();
    expect(claudeDesktopSessionId({ entrypoint: "claude-desktop", hostSessionId: "local_x/../y" })).toBeNull();
  });

  test("reads the app's session record", () => {
    expect(parseClaudeDesktopSession(JSON.stringify({ recordKind: "ccd", sessionId: DESKTOP, cliSessionId: CLI, title: " T ", isArchived: true })))
      .toEqual({ sessionId: DESKTOP, cliSessionId: CLI, title: "T", archived: true });
    expect(parseClaudeDesktopSession(JSON.stringify({ sessionId: "nope" }))).toBeNull();
    expect(parseClaudeDesktopSession("{")).toBeNull();
  });

  test("main windows are the ones titled for Claude", () => {
    const window = (title: string | null) => ({ title, role: "AXWindow" });
    expect(claudeMainWindowTitles([window("A — Claude"), window("Claude"), window("Settings"), window(null), { title: "Claude" }]))
      .toEqual(["A — Claude", "Claude"]);
  });

  test("line breaks become Shift-Return and long lines are split for the agent", () => {
    expect(composerKeystrokes("a\r\nb\tc")).toEqual([{ text: "a" }, { lineBreak: true }, { text: "b  c" }]);
    const long = composerKeystrokes("x".repeat(4_001));
    expect(long).toEqual([{ text: "x".repeat(4_000) }, { text: "x" }]);
  });
});

describe("deliverToClaudeDesktop", () => {
  test("brings the session forward, types, checks the words, presses Return and confirms the turn", async () => {
    const path = await transcript();
    const computer = fakeComputer({ path });
    await deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: BODY }, computer.deps);
    expect(methods(computer.calls)).toEqual([
      "permissions.snapshot",
      "drive.begin", "windows.list", "open", "windows.list",
      "input.text", "key:shift+return", "input.text",
      "composer.focus", "windows.list", "key:return", "drive.release",
    ]);
    expect(computer.calls.find((call) => call.method === "open")?.params.url)
      .toBe(`claude://code/continue?session=${DESKTOP}&source=desktop_action`);
    // Keys go to the app's process, never with a window that would bring it forward.
    for (const call of computer.calls.filter((call) => call.method.startsWith("input."))) {
      expect(call.params).toMatchObject({ bundleId: "com.anthropic.claudefordesktop", leaseId: "drive_1", leaseSecret: "secret" });
      expect(call.params.windowId).toBeUndefined();
    }
    expect(computer.calls.find((call) => call.method === "drive.begin")?.params)
      .toMatchObject({ targets: "com.anthropic.claudefordesktop", tiers: "read,act", screen: "live" });
    expect(computer.calls.at(-1)?.params.outcome).toBe("done");
    expect(computer.closed()).toBe(true);
  });

  test("skips the link when the app already shows the session", async () => {
    const path = await transcript();
    const computer = fakeComputer({ path, shownBefore: [`${TITLE} — Claude`] });
    await deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, computer.deps);
    expect(methods(computer.calls)).not.toContain("open");
  });

  test("refuses before typing when the app can't confirm which session it shows", async () => {
    const path = await transcript();
    const cases: Array<[string, (computer: ReturnType<typeof fakeComputer>) => void, RegExp]> = [
      ["no record", (c) => { c.sessions.splice(0, 1); }, /no record of session/],
      ["archived", (c) => { c.sessions[0]!.archived = true; }, /archived/],
      ["shared title", (c) => { c.sessions[1]!.title = TITLE; }, /also titled/],
    ];
    for (const [, mutate, message] of cases) {
      const computer = fakeComputer({ path });
      mutate(computer);
      const error = await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, computer.deps));
      expect(error.message).toMatch(message);
      expect(error.nothingSent).toBe(true);
      expect(computer.calls).toEqual([]);
    }
  });

  test("refuses when the link doesn't switch the window, or two main windows are open", async () => {
    const path = await transcript();
    const stuck = fakeComputer({ path, shownAfter: ["Other session — Claude"] });
    let now = 0;
    stuck.deps.now = () => (now += 1_000);
    const error = await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, stuck.deps));
    expect(error.message).toMatch(/didn't switch/);
    expect(methods(stuck.calls)).not.toContain("input.text");
    expect(stuck.calls.at(-1)).toMatchObject({ method: "drive.release", params: { outcome: "cancelled" } });

    const two = fakeComputer({ path, shownBefore: ["A — Claude", "B — Claude"] });
    expect((await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, two.deps))).message)
      .toMatch(/more than one main window/);
    expect(methods(two.calls)).not.toContain("input.text");
  });

  test("refuses before opening a lease when Accessibility permission is denied", async () => {
    const path = await transcript();
    const computer = fakeComputer({
      path,
      accessibility: "denied",
      bundlePath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app",
    });
    const error = await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, computer.deps));
    expect(error.nothingSent).toBe(true);
    expect(error.message).toContain("scout-computer://setup?need=accessibility");
    expect(error.message).toContain("ScoutComputer.app");
    expect(methods(computer.calls)).toEqual(["permissions.snapshot"]);
    expect(computer.closed()).toBe(false);
  });

  test("refuses when the lease is refused, ends, or nobody allows it", async () => {
    const path = await transcript();
    const refused = fakeComputer({ path, begin: { ok: false, error: "operator stopped Scout Computer" } });
    expect((await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, refused.deps))).message)
      .toMatch(/refused to drive the Claude app: operator stopped/);

    const denied = fakeComputer({ path, consent: "pending", leaseStatus: ["pending", "gone"] });
    expect((await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, denied.deps))).message)
      .toMatch(/refused at the host/);

    const waiting = fakeComputer({ path, consent: "pending", leaseStatus: ["pending"] });
    let now = 0;
    waiting.deps.now = () => (now += 10_000);
    expect((await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, waiting.deps))).message)
      .toMatch(/Nobody allowed Scout/);
    for (const computer of [denied, waiting]) {
      expect(methods(computer.calls)).not.toContain("input.text");
      expect(computer.calls.at(-1)?.method).toBe("drive.release");
    }
  });

  test("accepts only complete markdown renderings before Return", async () => {
    const body = "Review:\n- **one**\n- two";
    const rendered = "Review:\n• one\n• two";
    for (const actual of [rendered, rendered.slice(0, -1), "draft " + rendered]) {
      const path = await transcript();
      const computer = fakeComputer({ path });
      computer.deps.computerAgentCall = async (_, params) => params?.text === actual
        ? { ok: true } : { ok: false, error: "No text element holds that text." };
      const send = deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body }, computer.deps);
      if (actual === rendered) await send;
      else await refusal(send);
      expect(methods(computer.calls).includes("key:return")).toBe(actual === rendered);
    }
  });

  test("never presses Return when the composer doesn't hold exactly the words", async () => {
    const path = await transcript();
    const computer = fakeComputer({ path, focus: { ok: false, error: "No text element holds that text." } });
    const error = await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: BODY }, computer.deps));
    expect(error.message).toMatch(/doesn't hold exactly the message/);
    expect(error.nothingSent).toBe(true);
    expect(methods(computer.calls)).not.toContain("key:return");
  });

  test("never presses Return once the session has started a turn", async () => {
    const path = await transcript();
    const computer = fakeComputer({ path });
    const statuses = ["idle", "busy"] as const;
    let read = 0;
    computer.deps.claudeStatus = async () => statuses[Math.min(read++, 1)];
    const error = await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, computer.deps));
    expect(error.message).toMatch(/started a turn/);
    expect(methods(computer.calls)).not.toContain("key:return");
  });

  test("says Return was pressed when the transcript doesn't confirm the turn", async () => {
    const path = await transcript();
    const computer = fakeComputer({ path, recordTurn: false });
    const error = await refusal(deliverToClaudeDesktop({ desktopSessionId: DESKTOP, transcriptPath: path, body: "hi" }, computer.deps));
    expect(error.message).toMatch(/didn't record the message/);
    expect(error.nothingSent).toBe(false);
  });
});
