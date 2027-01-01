import { required } from "../../lib/shared/errors.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { App, PROTOCOL_VERSION, ProtocolError } from "./host-bridge";

type Message = Record<string, unknown>;

let posted: Message[];
let listeners: Set<(event: { data: unknown; source: unknown }) => void>;
let parent: { postMessage: (message: Message, origin: string) => void };
const globals: { window?: unknown } = globalThis;
const originalWindow = globals.window;

beforeEach(() => {
  posted = [];
  listeners = new Set();
  parent = { postMessage: (message) => posted.push(message) };
  globals.window = {
    parent,
    addEventListener: (_type: string, listener: (event: { data: unknown; source: unknown }) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: { data: unknown; source: unknown }) => void) => listeners.delete(listener),
  };
});

afterEach(() => {
  globals.window = originalWindow;
});

function hostSends(data: unknown, source: unknown = parent) {
  for (const listener of [...listeners]) listener({ data, source });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function connected(app: App, hostContext: Message = { theme: "dark" }) {
  const connecting = app.connect();
  const init = required(posted.at(-1), "posted");
  hostSends({
    jsonrpc: "2.0",
    id: init.id,
    result: {
      protocolVersion: PROTOCOL_VERSION,
      hostInfo: { name: "test-host", version: "1.0.0" },
      hostCapabilities: { openLinks: {}, serverTools: {} },
      hostContext,
    },
  });
  await connecting;
  posted.length = 0;
}

describe("App", () => {
  test("runs the ui/initialize handshake like the ext-apps SDK", async () => {
    const app = new App({ name: "Scout Test", version: "1.2.3" }, {}, { autoResize: false });
    const connecting = app.connect();
    expect(posted).toEqual([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "ui/initialize",
        params: { appCapabilities: {}, appInfo: { name: "Scout Test", version: "1.2.3" }, protocolVersion: "2026-01-26" },
      },
    ]);
    hostSends({
      jsonrpc: "2.0",
      id: 0,
      result: {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "test-host", version: "1.0.0" },
        hostCapabilities: { openLinks: {} },
        hostContext: { theme: "light", styles: { variables: { "--color-text-primary": "#000" } } },
      },
    });
    await connecting;
    expect(posted.at(-1)).toEqual({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(app.getHostVersion()).toEqual({ name: "test-host", version: "1.0.0" });
    expect(app.getHostCapabilities()).toEqual({ openLinks: {} });
    expect(app.getHostContext()?.theme).toBe("light");
  });

  test("ignores messages that do not come from the host frame", async () => {
    const app = new App({ name: "t", version: "1" }, {}, { autoResize: false });
    await connected(app);
    let results = 0;
    app.ontoolresult = () => results++;
    hostSends({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: {} }, {});
    hostSends({ method: "ui/notifications/tool-result", params: {} });
    await tick();
    expect(results).toBe(0);
  });

  test("delivers tool input and tool results, with content defaulting to an empty list", async () => {
    const app = new App({ name: "t", version: "1" }, {}, { autoResize: false });
    const inputs: unknown[] = [];
    const results: unknown[] = [];
    app.ontoolinput = (params) => inputs.push(params.arguments);
    app.ontoolresult = (result) => results.push(result);
    await connected(app);
    hostSends({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: { flightId: "f1" } } });
    hostSends({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { ok: true } } });
    expect(inputs).toEqual([]);
    await tick();
    expect(inputs).toEqual([{ flightId: "f1" }]);
    expect(results).toEqual([{ content: [], structuredContent: { ok: true } }]);
  });

  test("merges host context changes and hands the handler only the change", async () => {
    const app = new App({ name: "t", version: "1" }, {}, { autoResize: false });
    const changes: unknown[] = [];
    app.onhostcontextchanged = (context) => changes.push(context);
    await connected(app, { theme: "dark", locale: "en-US" });
    hostSends({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" } });
    await tick();
    expect(changes).toEqual([{ theme: "light" }]);
    expect(app.getHostContext()).toEqual({ theme: "light", locale: "en-US" });
  });

  test("calls server tools with a progress token and normalizes the result", async () => {
    const app = new App({ name: "t", version: "1" }, {}, { autoResize: false });
    await connected(app);
    const progress: unknown[] = [];
    const call = app.callServerTool(
      { name: "scout_work_snapshot", arguments: { workId: "w1" } },
      { onprogress: (p) => progress.push(p) },
    );
    const request = required(posted.at(-1), "posted");
    expect(request).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "scout_work_snapshot", arguments: { workId: "w1" }, _meta: { progressToken: 1 } },
    });
    hostSends({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1, total: 2 } });
    hostSends({ jsonrpc: "2.0", id: 1, result: { resultType: "complete", structuredContent: { opened: true } } });
    expect(await call).toEqual({ content: [], structuredContent: { opened: true } });
    expect(progress).toEqual([{ progress: 1, total: 2 }]);
  });

  test("rejects with the host's JSON-RPC error", async () => {
    const app = new App({ name: "t", version: "1" }, {}, { autoResize: false });
    await connected(app);
    const sending = app.sendMessage({ role: "user", content: [{ type: "text", text: "hi" }] });
    const request = required(posted.at(-1), "posted");
    expect(request.method).toBe("ui/message");
    hostSends({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: "Host refused" } });
    const error = await sending.catch((e) => e);
    expect(error).toBeInstanceOf(ProtocolError);
    expect(error.code).toBe(-32603);
    expect(error.message).toBe("Host refused");
  });

  test("answers ping and refuses requests it has no handler for", async () => {
    const app = new App({ name: "t", version: "1" }, {}, { autoResize: false });
    await connected(app);
    hostSends({ jsonrpc: "2.0", id: "p1", method: "ping" });
    hostSends({ jsonrpc: "2.0", id: 7, method: "ui/resource-teardown", params: {} });
    expect(posted).toEqual([
      { jsonrpc: "2.0", id: "p1", result: {} },
      { jsonrpc: "2.0", id: 7, error: { code: -32601, message: "Method not found" } },
    ]);
  });

  test("times out a request and tells the host it was cancelled", async () => {
    const app = new App({ name: "t", version: "1" }, {}, { autoResize: false });
    await connected(app);
    const error = await app.openLink({ url: "https://example.com" }, { timeout: 5 }).catch((e) => e);
    expect(error.message).toBe("Request timed out");
    expect(posted.at(-1)).toEqual({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 1, reason: "SdkError: Request timed out" },
    });
  });
});
