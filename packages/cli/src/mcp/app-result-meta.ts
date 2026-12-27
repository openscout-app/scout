/**
 * Adds what every Scout MCP App card needs to the results of the tools that
 * show one: which build answered (the card's footer label) and the Scout web
 * address its links open. The card reads both from the result's `_meta`, so
 * no tool's `structuredContent` changes.
 */
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";
import { resolveCliPackageRoot, resolveCliVersionString } from "../lib/shared/version.ts";

export const SCOUT_BUILD_META_KEY = "openscout/build";
export const SCOUT_WEB_META_KEY = "openscout/web";
/** Set to "unavailable" when a card's tool failed because the Scout runtime did not answer. */
export const SCOUT_RUNTIME_META_KEY = "openscout/runtime";
/** When the result that opens a Work card was made. It orders the cards of a chat, also after a reload. */
export const SCOUT_CARD_AT_META_KEY = "openscout/card-at";
const WORK_CARD_URI = "ui://scout/flight-tail.html";

/** Errors that mean no runtime answered, as opposed to a runtime that answered with a refusal. */
const RUNTIME_DOWN = /ECONNREFUSED|ENOENT|fetch failed|Unable to connect|socket connection was closed|connection refused|broker is not running|runtime is not running/iu;

export function isRuntimeDownError(text: string): boolean {
  return RUNTIME_DOWN.test(text);
}

export type ScoutBuildChannel = "live" | "dev";

type RequestHandler = (request: unknown, extra: unknown) => unknown;
type RegisteredTool = { _meta?: { ui?: { resourceUri?: unknown; visibility?: unknown } } };
type McpServerInternals = { _registeredTools?: Record<string, RegisteredTool> };
type ProtocolInternals = { _requestHandlers?: Map<string, RequestHandler> };

/** `dev` when this server runs from a source checkout or a dev instance, else `live`. */
export function resolveScoutBuildChannel(
  env: NodeJS.ProcessEnv,
  moduleUrl: string = import.meta.url,
): ScoutBuildChannel {
  const instance = env.OPENSCOUT_INSTANCE?.trim();
  if (instance && instance !== "prod") return "dev";
  return basename(fileURLToPath(moduleUrl)).endsWith(".ts") ? "dev" : "live";
}

const DISK_VERSION_CACHE_TTL_MS = 30_000;

/**
 * Periodically checks the on-disk @openscout/scout package version so a
 * long-lived direct-stdio MCP server notices when a newer build was installed
 * after startup.
 */
function createCachedDiskVersionReader(ttlMs = DISK_VERSION_CACHE_TTL_MS): () => string | null {
  let cachedAt = 0;
  let cachedVersion: string | null = null;
  return () => {
    const now = Date.now();
    if (cachedAt > 0 && now - cachedAt < ttlMs) return cachedVersion;
    cachedAt = now;
    try {
      const root = resolveCliPackageRoot();
      cachedVersion = root ? resolveCliVersionString({ packageDirectory: root }) : null;
    } catch {
      cachedVersion = null;
    }
    return cachedVersion;
  };
}

export function installScoutMcpAppResultMeta(
  server: McpServer,
  // Read on each call: shared tools see a different session's env on each connection.
  options: {
    channel: () => ScoutBuildChannel;
    version?: string;
    webOrigin?: () => string | null;
    /** Optional on-disk version reader for stale-process detection; defaults to cached package.json check. */
    diskVersion?: () => string | null;
  },
): void {
  const registered = (server as unknown as McpServerInternals)._registeredTools;
  const handlers = (server.server as unknown as ProtocolInternals)._requestHandlers;
  if (!registered || typeof registered !== "object" || !(handlers instanceof Map)) {
    throw new Error("MCP SDK internals changed: cannot add Scout card metadata");
  }
  const call = handlers.get("tools/call");
  if (!call) return;
  const readDiskVersion = options.diskVersion ?? (options.version ? () => null : createCachedDiskVersionReader());
  handlers.set("tools/call", async (request, extra) => {
    const result = await call(request, extra);
    const name = (request as { params?: { name?: unknown } } | undefined)?.params?.name;
    if (typeof name !== "string" || !Object.hasOwn(registered, name)) return result;
    // Tools that show a card, and the app-only tools cards call to refresh.
    const ui = registered[name]?._meta?.ui;
    const forCard = typeof ui?.resourceUri === "string" || (Array.isArray(ui?.visibility) && ui.visibility.includes("app"));
    if (!forCard) return result;
    if (!result || typeof result !== "object") return result;
    const typed = result as { _meta?: Record<string, unknown>; isError?: boolean; content?: Array<{ type?: string; text?: string }> };
    const runningVersion = options.version ?? SCOUT_APP_VERSION;
    const diskVersion = readDiskVersion();
    const stale = Boolean(diskVersion && diskVersion !== runningVersion);
    const buildMeta: Record<string, unknown> = {
      channel: options.channel(),
      version: runningVersion,
      ...(stale ? { diskVersion, stale: true } : {}),
    };
    const added: Record<string, unknown> = {
      [SCOUT_BUILD_META_KEY]: buildMeta,
    };
    if (ui?.resourceUri === WORK_CARD_URI && typed._meta?.[SCOUT_CARD_AT_META_KEY] === undefined) {
      added[SCOUT_CARD_AT_META_KEY] = Date.now();
    }
    const web = options.webOrigin?.();
    if (web) added[SCOUT_WEB_META_KEY] = web;
    if (typed.isError) {
      const text = typed.content?.find((block) => block?.type === "text")?.text ?? "";
      if (isRuntimeDownError(text)) added[SCOUT_RUNTIME_META_KEY] = "unavailable";
    }
    return { ...typed, _meta: { ...(typed._meta ?? {}), ...added } };
  });
}
