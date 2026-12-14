/**
 * scout-desktop: browser tabs in Scout Desktop, driven through the app's
 * browser relay.
 *
 * Scout Desktop (an Electron app) shows web pages as tabs the person can see.
 * It serves a Unix socket, mode 0600, and writes its path and a token to
 * `browser-relay.json` in the app's data folder, also mode 0600. This adapter
 * says hello with the token, attaches to a tab, and sends it Chrome DevTools
 * Protocol commands. There is no remote-debugging port. While attached, the
 * app shows "<driver> is using this page" over the tab, and the person can
 * take it back. The app refuses browser-wide CDP domains.
 *
 * The page scripts (snapshot, click, fill) are scout-native's.
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateBrowserTabId,
  type BrowserActionRequest,
  type BrowserAdapterHealth,
  type BrowserLease,
  type BrowserReceipt,
} from "@openscout/protocol";
import type { BrowserAdapter } from "./adapter.js";
import { buildClickScript, buildFillScript, SNAPSHOT_SCRIPT, type CdpSessionLike } from "./scout-native.js";

const RELAY_VERSION = 1;
const CALL_TIMEOUT_MS = 12_000;
/** A driver's connection stays open between actions, so the tab keeps showing who drives it. */
const IDLE_CLOSE_MS = 30_000;

export type ScoutDesktopRelayInfo = {
  version: number;
  socketPath: string;
  token: string;
  app?: string;
  pid?: number;
};

export type ScoutDesktopTarget = {
  targetId: number;
  url: string;
  title: string;
  instanceId: string | null;
  visible: boolean;
  driver: { name: string; since: number } | null;
};

export type ScoutDesktopAdapterOptions = {
  /** The relay's info file. Default: `SCOUT_DESKTOP_BROWSER_RELAY`, else the app's data folder. */
  infoPath?: string;
  /** Injection for unit tests. */
  connectSocket?: (socketPath: string) => Socket;
  idleCloseMs?: number;
};

/** Where Scout Desktop writes `browser-relay.json`: Electron's userData for the app. */
export function defaultScoutDesktopRelayInfoPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const explicit = env.SCOUT_DESKTOP_BROWSER_RELAY?.trim();
  if (explicit) return explicit;
  const home = homedir();
  if (platform === "darwin") return join(home, "Library", "Application Support", "Scout Desktop", "browser-relay.json");
  if (platform === "win32") return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "Scout Desktop", "browser-relay.json");
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "Scout Desktop", "browser-relay.json");
}

type Reply = { id?: number; ok?: boolean; result?: unknown; error?: string; event?: string };

/** One relay connection: line-delimited JSON, answered by id. */
class RelayConnection {
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private closed = false;
  readonly attached = new Set<number>();

  constructor(private readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (let at = this.buffer.indexOf("\n"); at >= 0; at = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        let message: Reply;
        try {
          message = JSON.parse(line) as Reply;
        } catch {
          continue;
        }
        if (message.event === "detached") {
          const targetId = (message as { targetId?: unknown }).targetId;
          if (typeof targetId === "number") this.attached.delete(targetId);
          continue;
        }
        if (typeof message.id !== "number") continue;
        const waiter = this.pending.get(message.id);
        if (!waiter) continue;
        this.pending.delete(message.id);
        if (message.ok) waiter.resolve(message.result);
        else waiter.reject(new Error(message.error ?? "Scout Desktop refused the request"));
      }
    });
    const fail = (error: Error) => {
      this.closed = true;
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
    };
    socket.on("close", () => fail(new Error("Scout Desktop closed the browser relay")));
    socket.on("error", (error) => fail(error));
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  call<T>(op: string, body: Record<string, unknown> = {}): Promise<T> {
    if (!this.isOpen) return Promise.reject(new Error("Scout Desktop's browser relay is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Scout Desktop ${op} timed out`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.write(`${JSON.stringify({ id, op, ...body })}\n`);
    });
  }

  /** CDP on one tab, attaching first. */
  session(targetId: number): CdpSessionLike {
    const call = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (!this.attached.has(targetId)) {
        await this.call("attach", { targetId });
        this.attached.add(targetId);
      }
      return this.call<T>("send", { targetId, method, params });
    };
    return {
      call,
      async evaluate<T>(expression: string): Promise<T> {
        const reply = await call<{
          result?: { value?: T };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
        if (reply.exceptionDetails) {
          throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? "Page script threw");
        }
        return reply.result?.value as T;
      },
      close() {},
    };
  }

  close(): void {
    this.closed = true;
    this.socket.destroy();
  }
}

export function createScoutDesktopAdapter(options: ScoutDesktopAdapterOptions = {}): BrowserAdapter {
  const infoPath = options.infoPath ?? defaultScoutDesktopRelayInfoPath();
  const connectSocket = options.connectSocket ?? ((socketPath: string) => connect(socketPath));
  const idleCloseMs = options.idleCloseMs ?? IDLE_CLOSE_MS;
  const connections = new Map<string, { relay: RelayConnection; timer: ReturnType<typeof setTimeout> | null }>();

  async function readInfo(): Promise<ScoutDesktopRelayInfo | null> {
    if (!existsSync(infoPath)) return null;
    try {
      const info = JSON.parse(await readFile(infoPath, "utf8")) as ScoutDesktopRelayInfo;
      if (typeof info.socketPath !== "string" || typeof info.token !== "string") return null;
      return info;
    } catch {
      return null;
    }
  }

  async function open(info: ScoutDesktopRelayInfo, driver: string): Promise<RelayConnection> {
    const socket = connectSocket(info.socketPath);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Scout Desktop's browser relay didn't answer")), CALL_TIMEOUT_MS);
      socket.once("connect", () => { clearTimeout(timer); resolve(); });
      socket.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
    const relay = new RelayConnection(socket);
    try {
      const hello = await relay.call<{ version?: number }>("hello", { token: info.token, name: driver });
      if (hello.version !== undefined && hello.version > RELAY_VERSION) {
        throw new Error(`Scout Desktop's browser relay is version ${hello.version}; this Scout knows version ${RELAY_VERSION}.`);
      }
      return relay;
    } catch (error) {
      relay.close();
      throw error;
    }
  }

  /** The driver's connection, reused while it keeps acting; closing it hands the tab back. */
  async function relayFor(driver: string): Promise<RelayConnection> {
    const held = connections.get(driver);
    if (held?.relay.isOpen) return held.relay;
    const info = await readInfo();
    if (!info) throw new Error("Scout Desktop is not running, or its browser relay is off.");
    const relay = await open(info, driver);
    connections.set(driver, { relay, timer: null });
    return relay;
  }

  function idle(driver: string): void {
    const held = connections.get(driver);
    if (!held) return;
    if (held.timer) clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      held.relay.close();
      if (connections.get(driver) === held) connections.delete(driver);
    }, idleCloseMs);
    held.timer.unref?.();
  }

  function pick(targets: ScoutDesktopTarget[], request: BrowserActionRequest): ScoutDesktopTarget | null {
    if (request.tabId !== undefined) {
      const normalized = request.tabId.trim();
      if (!normalized) return null;
      return targets.find((t) => String(t.targetId) === normalized) ?? null;
    }
    if (request.url) {
      const exact = targets.find((t) => t.url === request.url);
      if (exact) return exact;
    }
    return targets.find((t) => t.visible) ?? targets[0] ?? null;
  }

  const base = (request: BrowserActionRequest, lease?: BrowserLease) => ({
    action: request.action,
    adapter: "scout-desktop" as const,
    mode: "managed" as const,
    leaseId: lease?.leaseId,
    at: Date.now(),
  });

  return {
    id: "scout-desktop",

    async health(): Promise<BrowserAdapterHealth> {
      const info = await readInfo();
      if (!info) {
        return { id: "scout-desktop", available: false, mode: "managed", reason: "Scout Desktop is not running, or its browser relay is off." };
      }
      if (!existsSync(info.socketPath)) {
        return { id: "scout-desktop", available: false, mode: "managed", reason: "Scout Desktop's browser relay socket is missing." };
      }
      if (typeof info.pid === "number") {
        try {
          process.kill(info.pid, 0);
        } catch {
          return { id: "scout-desktop", available: false, mode: "managed", reason: "Scout Desktop has quit; its relay file is stale." };
        }
      }
      return { id: "scout-desktop", available: true, mode: "managed" };
    },

    async execute(request: BrowserActionRequest, lease?: BrowserLease): Promise<BrowserReceipt> {
      const receipt = base(request, lease);
      if (request.tabId !== undefined) {
        const validatedTabId = validateBrowserTabId(request.tabId);
        if (!validatedTabId.ok) {
          return {
            ...receipt,
            ok: false,
            controlAvailable: false,
            error: validatedTabId.error,
            data: { code: "invalid_tab_id" },
          };
        }
      }
      const driver = request.driverId || "agent";
      try {
        const relay = await relayFor(driver);
        try {
          const targets = () => relay.call<ScoutDesktopTarget[]>("targets");

          if (request.action === "tabs") {
            const list = await targets();
            return {
              ...receipt,
              ok: true,
              controlAvailable: true,
              data: {
                tabs: list.map((t) => ({ id: String(t.targetId), title: t.title, url: t.url, active: t.visible, driver: t.driver?.name ?? null })),
              },
            };
          }

          if (request.action === "open") {
            if (!request.url) return { ...receipt, ok: false, controlAvailable: true, error: "browser open requires a url." };
            const list = await targets();
            const reuse = !request.newTab ? pick(list, { ...request, url: undefined }) : null;
            let targetId: number;
            if (reuse) {
              targetId = reuse.targetId;
              if (reuse.url !== request.url) await relay.session(targetId).call("Page.navigate", { url: request.url });
            } else {
              targetId = (await relay.call<{ targetId: number }>("open", { url: request.url })).targetId;
            }
            const page = await waitForPage(relay.session(targetId), request.url);
            return {
              ...receipt,
              ok: true,
              url: page.url || request.url,
              title: page.title,
              controlAvailable: true,
              data: { tabId: String(targetId) },
            };
          }

          if (request.action === "close") {
            return {
              ...receipt,
              ok: false,
              controlAvailable: true,
              error: "Scout Desktop's tabs belong to the person; close them in the app.",
            };
          }

          const target = pick(await targets(), request);
          if (!target) {
            return { ...receipt, ok: false, controlAvailable: true, error: "Scout Desktop has no browser tab open. Call browser_open first." };
          }
          const session = relay.session(target.targetId);
          const tabId = String(target.targetId);

          if (request.action === "snapshot") {
            const snapshot = await session.evaluate<{
              url: string;
              title: string;
              viewport?: { width: number; height: number; deviceScaleFactor?: number };
              elements: unknown[];
              textExcerpt: string;
            }>(SNAPSHOT_SCRIPT);
            return {
              ...receipt,
              ok: true,
              url: snapshot.url,
              title: snapshot.title,
              viewport: snapshot.viewport,
              controlAvailable: true,
              snapshot,
              data: { tabId, elementCount: snapshot.elements.length },
            };
          }

          if (request.action === "click" || request.action === "fill") {
            const result = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string }>(
              request.action === "click"
                ? buildClickScript(request.selector, request.label)
                : buildFillScript(request.selector, request.label, request.text ?? ""),
            );
            return {
              ...receipt,
              ok: result.ok,
              url: result.url ?? target.url,
              title: result.title ?? target.title,
              controlAvailable: true,
              data: { ...result, tabId },
              error: result.ok ? undefined : (result.error ?? `${request.action === "click" ? "Click" : "Fill"} failed`),
            };
          }

          if (request.action === "resize") {
            if (request.reset || !request.viewport) {
              await session.call("Emulation.clearDeviceMetricsOverride");
            } else {
              await session.call("Emulation.setDeviceMetricsOverride", {
                width: request.viewport.width,
                height: request.viewport.height,
                deviceScaleFactor: request.viewport.deviceScaleFactor ?? 2,
                mobile: Boolean(request.viewport.mobile),
              });
            }
            return {
              ...receipt,
              ok: true,
              url: target.url,
              title: target.title,
              viewport: request.reset ? undefined : request.viewport,
              controlAvailable: true,
              data: { reset: Boolean(request.reset), tabId },
            };
          }

          if (request.action === "screenshot") {
            // The app captures the tab itself, within its size budget.
            const shot = await relay.call<{ dataUrl: string; width: number; height: number; bytes: number }>("capture", { targetId: target.targetId });
            const bytes = Buffer.from(shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1), "base64");
            const outPath = request.outputPath?.trim() || join(tmpdir(), `scout-browser-${receipt.at}.png`);
            await writeFile(outPath, bytes);
            return {
              ...receipt,
              ok: true,
              url: target.url,
              title: target.title,
              controlAvailable: true,
              artifactPath: outPath,
              data: { bytes: bytes.length, width: shot.width, height: shot.height, tabId },
            };
          }

          return {
            ...receipt,
            ok: false,
            url: target.url,
            controlAvailable: true,
            error: `Action '${request.action}' is not supported by scout-desktop.`,
          };
        } finally {
          idle(driver);
        }
      } catch (error) {
        return {
          ...receipt,
          ok: false,
          url: request.url,
          controlAvailable: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

/** Wait briefly for the DOM so an immediate snapshot or screenshot sees the page. */
async function waitForPage(session: CdpSessionLike, url: string): Promise<{ url: string; title: string }> {
  const read = () =>
    session.evaluate<{ readyState: string; url: string; title: string }>(
      "({ readyState: document.readyState, url: location.href, title: document.title })",
    );
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const state = await read().catch(() => null);
    if (state && state.readyState !== "loading" && (state.url !== "about:blank" || url === "about:blank")) return state;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return read();
}
