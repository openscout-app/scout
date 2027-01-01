import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { BrowserActionRequest } from "@openscout/protocol";
import { createScoutDesktopAdapter, defaultScoutDesktopRelayInfoPath } from "./scout-desktop.ts";

// A stand-in for Scout Desktop's browser relay: the same line protocol, one tab.
const TOKEN = "relay-token";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");

type Fake = {
  server: Server;
  connections: number;
  ops: string[];
  methods: string[];
  page: { url: string; title: string };
};

function serveFakeRelay(socketPath: string): Promise<Fake> {
  const fake: Fake = { server: null as never, connections: 0, ops: [], methods: [], page: { url: "http://localhost:5173/", title: "App" } };
  fake.server = createServer((socket: Socket) => {
    fake.connections += 1;
    let hello = false;
    let buffer = "";
    socket.setEncoding("utf8");
    const reply = (id: unknown, result: unknown) => socket.write(`${JSON.stringify({ id, ok: true, result })}\n`);
    const refuse = (id: unknown, error: string) => socket.write(`${JSON.stringify({ id, ok: false, error })}\n`);
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const m = JSON.parse(buffer.slice(0, at)) as { id: unknown; op: string; token: string; targetId: number; method: string; url: string; params: { url: string; expression: string } };
        buffer = buffer.slice(at + 1);
        fake.ops.push(m.op);
        if (m.op === "hello") {
          if (m.token !== TOKEN) refuse(m.id, "Bad relay token");
          else {
            hello = true;
            reply(m.id, { version: 1, app: "Scout Desktop" });
          }
          continue;
        }
        if (!hello) {
          refuse(m.id, "Say hello with the relay token first");
          continue;
        }
        switch (m.op) {
          case "targets":
            reply(m.id, [{ targetId: 7, url: fake.page.url, title: fake.page.title, instanceId: "scout-browser-1", visible: true, driver: null }]);
            break;
          case "open":
            fake.page = { url: m.url, title: "Opened" };
            reply(m.id, { targetId: 8, url: m.url });
            break;
          case "attach":
            reply(m.id, { targetId: m.targetId });
            break;
          case "send": {
            fake.methods.push(m.method);
            if (m.method === "Page.navigate") {
              fake.page = { url: m.params.url, title: "Navigated" };
              reply(m.id, { frameId: "f" });
            } else if (m.method === "Runtime.evaluate") {
              const expression = String(m.params.expression);
              const value = expression.includes("textExcerpt")
                ? { ...fake.page, elements: [{ ref: "e1" }], textExcerpt: "Hello" }
                : expression.includes("readyState")
                  ? { readyState: "complete", ...fake.page }
                  : { ok: true, url: fake.page.url, title: fake.page.title };
              reply(m.id, { result: { value } });
            } else reply(m.id, {});
            break;
          }
          case "capture":
            reply(m.id, { dataUrl: `data:image/png;base64,${PNG}`, width: 800, height: 600, bytes: 4 });
            break;
          default:
            refuse(m.id, `Unknown relay op ${m.op}`);
        }
      }
    });
  });
  return new Promise((resolve) => fake.server.listen(socketPath, () => resolve(fake)));
}

const request = (action: BrowserActionRequest["action"], extra: Partial<BrowserActionRequest> = {}): BrowserActionRequest => ({
  action,
  driverId: "agent.test",
  ...extra,
});

describe("scout-desktop browser adapter", () => {
  let dir: string;
  let fake: Fake | null = null;
  let infoPath: string;

  beforeEach(() => {
    dir = mkdtempSync("/tmp/scout-desktop-test-");
    infoPath = join(dir, "browser-relay.json");
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => (fake ? fake.server.close(() => resolve()) : resolve()));
    fake = null;
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(token = TOKEN) {
    const socketPath = join(dir, "relay.sock");
    fake = await serveFakeRelay(socketPath);
    writeFileSync(infoPath, JSON.stringify({ version: 1, socketPath, token, pid: process.pid, app: "Scout Desktop" }));
    return createScoutDesktopAdapter({ infoPath, idleCloseMs: 50 });
  }

  test("is unavailable until Scout Desktop writes its relay file", async () => {
    const adapter = createScoutDesktopAdapter({ infoPath });
    expect(await adapter.health()).toMatchObject({ id: "scout-desktop", available: false });
    const receipt = await adapter.execute(request("snapshot"));
    expect(receipt).toMatchObject({ ok: false, adapter: "scout-desktop", controlAvailable: false });
    expect(receipt.error).toContain("Scout Desktop is not running");
  });

  test("reports a stale relay file from an app that quit", async () => {
    writeFileSync(join(dir, "relay.sock"), "");
    writeFileSync(infoPath, JSON.stringify({ version: 1, socketPath: join(dir, "relay.sock"), token: TOKEN, pid: 2 ** 22 + 1 }));
    expect(await createScoutDesktopAdapter({ infoPath }).health()).toMatchObject({ available: false, reason: expect.stringContaining("stale") });
  });

  test("navigates the shown tab, snapshots it with one connection, then hands it back when idle", async () => {
    const adapter = await start();
    expect(await adapter.health()).toMatchObject({ available: true, mode: "managed" });

    const opened = await adapter.execute(request("open", { url: "http://localhost:3000/settings" }));
    expect(opened).toMatchObject({ ok: true, url: "http://localhost:3000/settings", title: "Navigated", data: { tabId: "7" } });
    expect(fake?.methods[0]).toBe("Page.navigate");

    const snapshot = await adapter.execute(request("snapshot"));
    expect(snapshot).toMatchObject({ ok: true, title: "Navigated", data: { tabId: "7", elementCount: 1 } });
    expect(fake?.connections).toBe(1);
    expect(fake?.ops.filter((op) => op === "hello")).toHaveLength(1);
    expect(fake?.ops.filter((op) => op === "attach")).toHaveLength(1);

    await new Promise((resolve) => setTimeout(resolve, 120));
    await adapter.execute(request("tabs"));
    expect(fake?.connections).toBe(2);
  });

  test("opens a new tab when asked, and lists tabs by id", async () => {
    const adapter = await start();
    const opened = await adapter.execute(request("open", { url: "https://example.com/", newTab: true }));
    expect(opened).toMatchObject({ ok: true, title: "Opened", data: { tabId: "8" } });
    expect(fake?.ops).toContain("open");
    const tabs = await adapter.execute(request("tabs"));
    expect(tabs.data).toEqual({ tabs: [{ id: "7", title: "Opened", url: "https://example.com/", active: true, driver: null }] });
  });

  test("clicks, fills and resizes through the tab's CDP session", async () => {
    const adapter = await start();
    expect(await adapter.execute(request("click", { selector: "#save" }))).toMatchObject({ ok: true, data: { tabId: "7" } });
    expect(await adapter.execute(request("fill", { selector: "input", text: "hi" }))).toMatchObject({ ok: true });
    expect(await adapter.execute(request("resize", { viewport: { width: 390, height: 844, mobile: true } }))).toMatchObject({ ok: true, viewport: { width: 390 } });
    expect(fake?.methods).toEqual(["Runtime.evaluate", "Runtime.evaluate", "Emulation.setDeviceMetricsOverride"]);
  });

  test("writes the app's capture of the tab for a screenshot", async () => {
    const adapter = await start();
    const outputPath = join(dir, "shot.png");
    const shot = await adapter.execute(request("screenshot", { outputPath }));
    expect(shot).toMatchObject({ ok: true, artifactPath: outputPath, data: { bytes: 4, width: 800, height: 600 } });
    expect(readFileSync(outputPath).toString("base64")).toBe(PNG);
  });

  test("leaves closing tabs to the person", async () => {
    const adapter = await start();
    const receipt = await adapter.execute(request("close"));
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("close them in the app");
  });

  test("surfaces a refused hello", async () => {
    const adapter = await start("wrong-token");
    const receipt = await adapter.execute(request("tabs"));
    expect(receipt).toMatchObject({ ok: false, error: "Bad relay token" });
  });

  test("finds the relay file in Scout Desktop's data folder", () => {
    expect(defaultScoutDesktopRelayInfoPath({ SCOUT_DESKTOP_BROWSER_RELAY: "/x/relay.json" })).toBe("/x/relay.json");
    expect(defaultScoutDesktopRelayInfoPath({}, "darwin")).toEndWith(join("Library", "Application Support", "Scout Desktop", "browser-relay.json"));
    expect(defaultScoutDesktopRelayInfoPath({ XDG_CONFIG_HOME: "/cfg" }, "linux")).toBe(join("/cfg", "Scout Desktop", "browser-relay.json"));
    expect(existsSync(infoPath)).toBe(false);
  });
});
