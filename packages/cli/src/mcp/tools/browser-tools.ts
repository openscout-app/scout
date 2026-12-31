import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { BROWSER_ADAPTER_IDS, type BrowserActionRequest } from "@openscout/protocol";
import type { BrowserResult, ScoutProfileSetupRunner } from "../../lib/browser-setup.ts";
import { deferred, lazyClient, type LazyClient } from "../lazy.ts";

const setupModule = deferred(() => import("../../lib/browser-setup.ts"));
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

function formatReceipt(receipt: BrowserResult) {
  const next = receipt.next ?? (receipt.data as { next?: unknown } | undefined)?.next;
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
  providedRouter?: BrowserToolRouter | LazyClient<BrowserToolRouter>,
  defaultDriverId = "scout-mcp",
  injectedSetup?: ScoutProfileSetupRunner,
): void {
  const router = providedRouter ?? lazyClient<BrowserToolRouter>(async () => (await browserUse()).createDefaultBrowserRouter());
  const setup: ScoutProfileSetupRunner = injectedSetup ?? (async options =>
    (await setupModule()).defaultScoutProfileSetup(providedRouter ? { dryRun: true } : options));
  const execute = async (request: BrowserActionRequest) =>
    formatReceipt(await (await setupModule()).executeBrowser(router, request, setup));
  server.registerTool(
    "scua_browser_status",
    {
      description: "Check Scout's real non-headless browser adapters (normal Chrome's Scout profile, Chrome/Safari companion, managed Chrome over CDP, Safari, external engines) and active lease. A Scout profile without the Scout Browser Companion extension reports what is missing. Managed Chrome works directly over CDP even when Scout Computer is offline (pass direct=true or screen='live' on scua_browser_open). Prefer Scout browser tools over headless browsing.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const { statusAdapters, readiness } = await setupModule();
      const adapters = statusAdapters(await router.health());
      const lease = await router.currentLease();
      const summary = readiness(adapters, await setup({ dryRun: true }));
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ adapters, lease, readiness: summary }, null, 2) }],
      };
    },
  );

  server.registerTool(
    "scua_browser_profiles",
    {
      description: "List Chrome profiles available to Scout: normal Chrome profiles split into Scout-scoped profiles (Mode 1 default, e.g. 'Scout') and personal profiles (Mode 2, requires explicit permission), plus any isolated managed CDP profiles.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      return execute({
        action: "profiles",
        driverId: defaultDriverId,
        adapter: "scout-native",
      });
    },
  );

  server.registerTool(
    "scua_browser_open",
    {
      description: "Open a URL in a real non-headless browser through Scout. Normal Google Chrome has two modes and is never relaunched with a separate user data folder: (1) the Scout profile (default; mode='regular', profile 'Scout', a peer of the operator's own profiles), driven by the Scout Browser Companion extension installed in that profile only, and (2) the operator's own profile on purpose (mode='regular' + profile + allowPersonalProfile=true or a personal-profile lease), only where the operator set the extension up as a personal profile. Scout prepares Companion when missing and reports remaining approvals. Managed Chrome on an optional separate Chromium-family browser defaults to Virtual Agent Space (pass direct=true or screen='live' for direct CDP).",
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
        const summary = (await setupModule()).readiness(await router.health(), await setup({ dryRun: true }));
        summary.next = "Choose direct browsing or the agent screen, not both.";
        summary.needsApproval = [];
        summary.notWorking.unshift("Conflicting screen options.");
        return formatReceipt({
          readiness: summary, next: summary.next,
          ok: false,
          action: "open",
          adapter: args.adapter ?? "scout-native",
          mode: args.mode ?? "managed",
          controlAvailable: false,
          error: "direct=true cannot be combined with screen='agent'. Pass direct=true (or screen='live') for direct browsing, or screen='agent' for Virtual Agent Space.",
          at: Date.now(),
        });
      }
      const { direct, allowOrigins, ...options } = args;
      return execute({
        ...options, action: "open",
        driverId: defaultDriverId,
        screen: args.screen ?? (direct ? "live" : undefined),
        policy: allowOrigins?.length ? { allowOrigins } : undefined,
      });
    },
  );

  server.registerTool(
    "scua_browser_tabs",
    {
      description: "List open tabs in Scout's active non-headless browser session.",
      inputSchema: {
        ...routingAuthSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    args => execute({ ...args, action: "tabs", driverId: defaultDriverId }),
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
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ secretCutoffOrigins, ...args }) => {
      return execute({
        ...args, action: "snapshot", driverId: defaultDriverId,
        policy: secretCutoffOrigins?.length ? { secretCutoffOrigins } : undefined,
      });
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
    args => execute({ ...args, action: "click", driverId: defaultDriverId }),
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
    args => execute({ ...args, action: "fill", driverId: defaultDriverId }),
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
    async ({ width, height, mobile, deviceScaleFactor, ...args }) => execute({
      ...args, action: "resize", driverId: defaultDriverId,
      viewport: width && height ? { width, height, mobile, deviceScaleFactor } : undefined,
    }),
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
    async ({ secretCutoffOrigins, ...args }) => {
      return execute({
        ...args, action: "screenshot", driverId: defaultDriverId,
        policy: secretCutoffOrigins?.length ? { secretCutoffOrigins } : undefined,
      });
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
    args => execute({ ...args, action: "close", driverId: defaultDriverId }),
  );
}
