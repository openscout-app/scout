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
  const setup: ScoutProfileSetupRunner = async options => injectedSetup
    ? injectedSetup(options)
    : (await setupModule()).defaultScoutProfileSetup(providedRouter ? { dryRun: true } : options);
  // Keep the transport's driver identity and action outside tool input. Pick
  // only the five routing fields shared by all profile-aware browser tools.
  const execute = async (
    request: Omit<BrowserActionRequest, "driverId" | keyof typeof routingAuthSchema>,
    route: Pick<BrowserActionRequest, keyof typeof routingAuthSchema>,
  ) => {
    const { adapter, mode, profile, profileScope, allowPersonalProfile } = route;
    const { executeBrowser } = await setupModule();
    return formatReceipt(await executeBrowser(router, {
      ...request, driverId: defaultDriverId, adapter, mode, profile, profileScope, allowPersonalProfile,
    }, setup));
  };
  const idempotentAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true };
  server.registerTool(
    "scua_browser_status",
    {
      description: "Check browser adapters, the active lease and Scout Browser Companion. A disconnected Chrome profile can reconnect with its saved role. Prefer Scout browser tools over headless browsing.",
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
      description: "List Scout, personal (explicit permission required) and managed Chrome profiles.",
      inputSchema: {},
      annotations: idempotentAnnotations,
    },
    () => execute({ action: "profiles" }, { adapter: "scout-native" }),
  );

  server.registerTool(
    "scua_browser_open",
    {
      description: "Open a URL in a real browser. Normal Chrome (mode='regular') defaults to the dedicated Scout profile with Companion. Never use a separate user data folder. Personal profiles require their own Companion setup, profile name and allowPersonalProfile=true or a personal-profile lease. Scout reports any missing approvals. Managed Chrome defaults to Virtual Agent Space (direct=true or screen='live' for direct CDP). An action the operator refused, has not answered or paused is not run.",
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
      return execute({
        action: "open",
        url: args.url,
        screen: args.screen ?? (args.direct ? "live" : undefined),
        pip: args.pip,
        newTab: args.newTab,
        background: args.background,
        policy: args.allowOrigins?.length ? { allowOrigins: args.allowOrigins } : undefined,
      }, args);
    },
  );

  server.registerTool(
    "scua_browser_tabs",
    {
      description: "List open tabs in Scout's active non-headless browser session.",
      inputSchema: {
        ...routingAuthSchema,
      },
      annotations: idempotentAnnotations,
    },
    (args) => execute({ action: "tabs" }, args),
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
      annotations: idempotentAnnotations,
    },
    (args) => execute({
      action: "snapshot",
      tabId: args.tabId,
      url: args.url,
      policy: args.secretCutoffOrigins?.length ? { secretCutoffOrigins: args.secretCutoffOrigins } : undefined,
    }, args),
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
    (args) => execute({
      action: "click",
      selector: args.selector,
      label: args.label,
      tabId: args.tabId,
    }, args),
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
    (args) => execute({
      action: "fill",
      selector: args.selector,
      label: args.label,
      text: args.text,
      tabId: args.tabId,
    }, args),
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
    (args) => execute({
      action: "resize",
      viewport: args.width && args.height
        ? {
            width: args.width,
            height: args.height,
            mobile: args.mobile,
            deviceScaleFactor: args.deviceScaleFactor,
          }
        : undefined,
      reset: args.reset,
      tabId: args.tabId,
    }, args),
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
    (args) => execute({
      action: "screenshot",
      tabId: args.tabId,
      url: args.url,
      outputPath: args.outputPath,
      policy: args.secretCutoffOrigins?.length ? { secretCutoffOrigins: args.secretCutoffOrigins } : undefined,
    }, args),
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
    (args) => execute({
      action: "close",
      scope: args.scope,
      tabId: args.tabId,
    }, args),
  );
}
