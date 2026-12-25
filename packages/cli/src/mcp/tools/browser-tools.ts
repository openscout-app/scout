import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { BROWSER_ADAPTER_IDS, type BrowserReceipt } from "@openscout/protocol";
import { deferred, lazyClient, type LazyClient } from "../lazy.ts";

const browserUse = deferred(() => import("@openscout/runtime/browser-use"));

type BrowserRouter = InstanceType<Awaited<ReturnType<typeof browserUse>>["BrowserRouter"]>;
type BrowserToolRouter = Pick<BrowserRouter, "health" | "execute" | "currentLease">;

const adapterSchema = z.enum(BROWSER_ADAPTER_IDS).optional();
const modeSchema = z.enum(["companion", "managed", "regular", "remote"]).optional();
const profileScopeSchema = z.enum(["scout-scoped", "personal", "managed"]).optional();
const tabIdSchema = z.string().trim().min(1).optional();

/** Shared routing and two-mode profile authorization schema across all browser action tools. */
const routingAuthSchema = {
  adapter: adapterSchema,
  mode: modeSchema,
  profile: z.string().optional(),
  profileScope: profileScopeSchema,
  allowPersonalProfile: z.boolean().optional(),
};

function formatReceipt(receipt: BrowserReceipt) {
  const next = (receipt.data as { next?: unknown } | undefined)?.next;
  const payload = typeof next === "string" ? { ...receipt, next } : receipt;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    isError: !receipt.ok,
  };
}

/**
 * Register Scout Computer's scua_browser_* MCP tools onto the Scout MCP server.
 * All calls route through one shared BrowserRouter so leases, origin
 * allow-lists, secret cutoffs, and adapter fallback apply uniformly.
 */
export function registerBrowserTools(
  server: McpServer,
  router: BrowserToolRouter | LazyClient<BrowserToolRouter> = lazyClient<BrowserToolRouter>(async () => (await browserUse()).createDefaultBrowserRouter()),
  defaultDriverId = "scout-mcp",
): void {
  server.registerTool(
    "scua_browser_status",
    {
      description: "Check Scout's real non-headless browser adapters (normal Chrome's Scout profile, Chrome/Safari companion, managed Chrome over CDP, Safari, external engines) and active lease. A Scout profile without the Scout Browser Companion extension reports what is missing. Managed Chrome works directly over CDP even when Scout Computer is offline (pass direct=true or screen='live' on scua_browser_open). Prefer Scout browser tools over headless browsing.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const [adapters, lease] = [await router.health(), await router.currentLease()];
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ adapters, lease }, null, 2) }],
      };
    },
  );

  server.registerTool(
    "scua_browser_profiles",
    {
      description: "List Chrome profiles available to Scout: normal Chrome profiles split into Scout-scoped profiles (Mode 1 default, e.g. 'Scout') and personal profiles (Mode 2, requires explicit permission), plus any isolated managed CDP profiles.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const receipt = await router.execute({
        action: "profiles",
        driverId: defaultDriverId,
        adapter: "scout-native",
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_open",
    {
      description: "Open a URL in a real non-headless browser through Scout. Normal Google Chrome has two modes and is never relaunched with a separate user data folder: (1) the Scout profile (default; mode='regular', profile 'Scout', a peer of the operator's own profiles), driven by the Scout Browser Companion extension installed in that profile only, and (2) the operator's own profile on purpose (mode='regular' + profile + allowPersonalProfile=true or a personal-profile lease), only where the operator set the extension up as a personal profile. Without the extension, open still works and the receipt says what is missing (`scout browser setup --dry-run` checks). Managed Chrome on an optional separate Chromium-family browser defaults to Virtual Agent Space (pass direct=true or screen='live' for direct CDP).",
      inputSchema: {
        url: z.string().url(),
        direct: z.boolean().optional(),
        screen: z.enum(["agent", "live"]).optional(),
        pip: z.boolean().optional(),
        ...routingAuthSchema,
        newTab: z.boolean().optional(),
        background: z.boolean().optional(),
        allowOrigins: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      if (args.direct && args.screen === "agent") {
        return formatReceipt({
          ok: false,
          action: "open",
          adapter: args.adapter ?? "scout-native",
          mode: args.mode ?? "managed",
          controlAvailable: false,
          error: "direct=true cannot be combined with screen='agent'. Pass direct=true (or screen='live') for direct browsing, or screen='agent' for Virtual Agent Space.",
          at: Date.now(),
        });
      }
      const receipt = await router.execute({
        action: "open",
        driverId: defaultDriverId,
        url: args.url,
        screen: args.screen ?? (args.direct ? "live" : undefined),
        pip: args.pip,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
        adapter: args.adapter,
        mode: args.mode,
        newTab: args.newTab,
        background: args.background,
        policy: args.allowOrigins?.length ? { allowOrigins: args.allowOrigins } : undefined,
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_tabs",
    {
      description: "List open tabs in Scout's active non-headless browser session.",
      inputSchema: {
        ...routingAuthSchema,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      const receipt = await router.execute({
        action: "tabs",
        driverId: defaultDriverId,
        adapter: args.adapter,
        mode: args.mode,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_snapshot",
    {
      description: "Inspect the live DOM, interactive elements, selectors, and text of the active non-headless browser page.",
      inputSchema: {
        ...routingAuthSchema,
        tabId: tabIdSchema,
        url: z.string().optional(),
        secretCutoffOrigins: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      const receipt = await router.execute({
        action: "snapshot",
        driverId: defaultDriverId,
        adapter: args.adapter,
        mode: args.mode,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
        tabId: args.tabId,
        url: args.url,
        policy: args.secretCutoffOrigins?.length ? { secretCutoffOrigins: args.secretCutoffOrigins } : undefined,
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_click",
    {
      description: "Click an element on the active page by CSS selector or visible text label.",
      inputSchema: {
        selector: z.string().optional(),
        label: z.string().optional(),
        ...routingAuthSchema,
        tabId: tabIdSchema,
      },
    },
    async (args) => {
      const receipt = await router.execute({
        action: "click",
        driverId: defaultDriverId,
        selector: args.selector,
        label: args.label,
        adapter: args.adapter,
        mode: args.mode,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
        tabId: args.tabId,
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_fill",
    {
      description: "Fill text into an input, textarea, or editable field on the active page by CSS selector or visible label.",
      inputSchema: {
        selector: z.string().optional(),
        label: z.string().optional(),
        text: z.string(),
        ...routingAuthSchema,
        tabId: tabIdSchema,
      },
    },
    async (args) => {
      const receipt = await router.execute({
        action: "fill",
        driverId: defaultDriverId,
        selector: args.selector,
        label: args.label,
        text: args.text,
        adapter: args.adapter,
        mode: args.mode,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
        tabId: args.tabId,
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_resize",
    {
      description: "Resize the active browser viewport (with optional mobile emulation) or reset it to default.",
      inputSchema: {
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        mobile: z.boolean().optional(),
        deviceScaleFactor: z.number().positive().optional(),
        reset: z.boolean().optional(),
        ...routingAuthSchema,
        tabId: tabIdSchema,
      },
    },
    async (args) => {
      const receipt = await router.execute({
        action: "resize",
        driverId: defaultDriverId,
        viewport: args.width && args.height
          ? {
              width: args.width,
              height: args.height,
              mobile: args.mobile,
              deviceScaleFactor: args.deviceScaleFactor,
            }
          : undefined,
        reset: args.reset,
        adapter: args.adapter,
        mode: args.mode,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
        tabId: args.tabId,
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_screenshot",
    {
      description: "Capture a PNG screenshot of the active non-headless browser tab and return the saved file path.",
      inputSchema: {
        ...routingAuthSchema,
        tabId: tabIdSchema,
        url: z.string().optional(),
        outputPath: z.string().optional(),
        secretCutoffOrigins: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      const receipt = await router.execute({
        action: "screenshot",
        driverId: defaultDriverId,
        adapter: args.adapter,
        mode: args.mode,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
        tabId: args.tabId,
        url: args.url,
        outputPath: args.outputPath,
        policy: args.secretCutoffOrigins?.length ? { secretCutoffOrigins: args.secretCutoffOrigins } : undefined,
      });
      return formatReceipt(receipt);
    },
  );

  server.registerTool(
    "scua_browser_close",
    {
      description: "Close the active tab or managed browser session.",
      inputSchema: {
        scope: z.enum(["tab", "browser"]).optional(),
        ...routingAuthSchema,
        tabId: tabIdSchema,
      },
    },
    async (args) => {
      const receipt = await router.execute({
        action: "close",
        driverId: defaultDriverId,
        scope: args.scope,
        adapter: args.adapter,
        mode: args.mode,
        profile: args.profile,
        profileScope: args.profileScope,
        allowPersonalProfile: args.allowPersonalProfile,
        tabId: args.tabId,
      });
      return formatReceipt(receipt);
    },
  );
}
