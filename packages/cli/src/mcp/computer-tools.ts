import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { ComputerReceipt } from "@openscout/protocol";
import { createScoutComputerClient, type ScoutComputerClient } from "@openscout/runtime";

function formatReceipt(receipt: ComputerReceipt) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(receipt, null, 2) }],
    isError: !receipt.ok,
  };
}

/**
 * Register Scout Computer's native desktop MCP tools (`scout_computer_*`) onto
 * the Scout MCP server with drive-lease supervision HUD and off-screen agent
 * layer parity.
 */
export function registerComputerTools(
  server: McpServer,
  client: ScoutComputerClient = createScoutComputerClient(),
): void {
  server.registerTool(
    "scout_computer_status",
    {
      title: "Scout Computer · Status",
      description: "Check Scout Computer availability, background agent connection, active drive lease, agent layer state, and macOS Accessibility and Screen Recording permissions.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const status = await client.status();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
        isError: !status.available,
      };
    },
  );

  server.registerTool(
    "scout_computer_drive_begin",
    {
      title: "Scout Computer · Begin Drive Lease",
      description:
        "Announce that Scout is driving this host and show the agent identity and task in the Scout Computer supervision HUD. Background is the default drive mode. " +
        "Name what the run may touch: targets (app bundle ids such as com.apple.Safari, or \"agent-screen\" for the agent's own off-screen display), " +
        "tiers (read: windows, UI tree, screenshots; act: pointer, keys, text; default read) and screen (agent, the default, or live for the operator's screen). " +
        "When the host's Scout Computer and runtime support scoped leases, the receipt has data.consent: active means the lease can be used now; " +
        "pending means the operator has been asked at the host, and each act answers pending until they decide. " +
        "On an older host, targets, tiers and screen are not applied and data.note says so. " +
        "To join another agent's screen instead of opening one, pass joinScreen (that screen's id) and joinRole (watch or act) together, with targets that name agent-screen and tiers read or act to watch, act to act. " +
        "A join cannot have any-app in targets: name each app by bundle id. " +
        "The screen's opener will see what an acting joiner puts there, in its snapshots and recordings; it still cannot act in or read an app its own lease does not name. " +
        "The operator is asked at the host unless they have always allowed that join. A watcher sees everything on the screen. Joining gives no app: this lease must name each app it acts in. " +
        "Once the join is active the receipt (or scout_computer_drive_status) has screenId and joinRole, and the layer tools use that screen. " +
        "A join works only under a scoped lease on a host that serves shared agent screens; anywhere else it is refused and no lease is begun.",
      inputSchema: {
        task: z.string().min(1),
        agent: z.string().optional(),
        mode: z.enum(["background", "attention"]).optional(),
        sessionId: z.string().optional(),
        project: z.string().optional(),
        watchBundleId: z.string().optional(),
        showSupervisionLabel: z.boolean().optional(),
        pointerControl: z.boolean().optional(),
        targets: z.array(z.string().min(1).max(255)).max(32).optional(),
        tiers: z.array(z.enum(["read", "act"])).max(2).optional(),
        screen: z.enum(["agent", "live"]).optional(),
        joinScreen: z.string().min(1).max(128).optional(),
        joinRole: z.enum(["watch", "act"]).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.driveBegin(args)),
  );

  server.registerTool(
    "scout_computer_drive_release",
    {
      title: "Scout Computer · Release Drive Lease",
      description: "Give control back to the operator and record a terminal outcome on the Scout Computer drive lease.",
      inputSchema: {
        leaseId: z.string().min(1),
        outcome: z.enum(["done", "failed", "cancelled"]).optional(),
        summary: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.driveRelease(args)),
  );

  server.registerTool(
    "scout_computer_drive_status",
    {
      title: "Scout Computer · Drive Status",
      description: "Read active and recently completed Scout Computer drive leases from the native agent.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const status = await client.driveStatus();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
        isError: !status.connected,
      };
    },
  );

  server.registerTool(
    "scout_computer_drive_note",
    {
      title: "Scout Computer · Drive Note",
      description:
        "Set the active drive run's current activity line (keep it under 80 characters), shown to the operator in the floating Scout Computer supervision HUD. " +
        "Each note replaces the previous one; it is not appended to a log. Needs an active drive lease. " +
        "Line breaks and control characters become spaces, and a line over 200 characters is trimmed (the receipt then has data.truncated: true and the stored line).",
      inputSchema: {
        line: z.string().min(1),
        leaseId: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.driveNote(args)),
  );

  server.registerTool(
    "scout_computer_layer_open",
    {
      title: "Scout Computer · Open Agent Layer",
      description: "Move an app's windows (or a single window by windowId/windowTitle) onto a private virtual display with a small PiP viewer so Scout can act off the operator's screen using blink acts. " +
        "Under a scoped lease (pass its leaseId, or the last one this session began) this goes through the runtime to the lease's own agent screen and is never run another way. There, apps (or bundleId) names up to 4 apps by bundle id, each of which the lease must name: all the open windows of those apps move to the agent's own screen, " +
        "and they go back when the run ends. Leave pid, windowId and windowTitle out. Without apps the screen opens empty. " +
        "sharing says who else may use the screen: private (the default), watch (other agents may watch) or act (other agents may watch or act). It works only under a scoped lease on a host that serves shared agent screens; anywhere else it is refused.",
      inputSchema: {
        leaseId: z.string().optional(),
        apps: z.array(z.string().min(1)).max(4).optional(),
        sharing: z.enum(["private", "watch", "act"]).optional(),
        bundleId: z.string().optional(),
        pid: z.number().int().positive().optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        pip: z.boolean().optional(),
        windowId: z.number().int().positive().optional(),
        windowTitle: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.layerOpen(args)),
  );

  server.registerTool(
    "scout_computer_layer_place",
    {
      title: "Scout Computer · Place Apps On Agent Screen",
      description:
        "Move apps onto the agent's own screen under a scoped lease. All the open windows of the named apps move to the agent's own screen, and they go back when the run ends. " +
        "apps is 1 to 4 bundle ids; the lease must name each one and agent-screen, and include the act tier. Works only under a scoped lease (pass its leaseId, or the last one this session began): " +
        "it goes through the runtime and is never run another way. Until data.apps shows an app onScreen, acts on that app are refused.",
      inputSchema: {
        apps: z.array(z.string().min(1)).min(1).max(4),
        leaseId: z.string().optional(),
        screenId: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.layerPlace(args)),
  );

  server.registerTool(
    "scout_computer_layer_share",
    {
      title: "Scout Computer · Share Agent Screen",
      description:
        "Change who else may use the agent screen this lease opened: private (nobody), watch (other agents may watch) or act (other agents may watch or act). " +
        "Only the lease that opened the screen may change it. Lowering the level to private removes every agent that joined; lowering it to watch makes every acting agent a watcher; in both cases the windows they placed go back first. Raising it adds nobody: " +
        "another agent joins with its own scout_computer_drive_begin (joinScreen, joinRole), and the operator is asked. " +
        "The screen's opener will see what an acting joiner puts there, in its snapshots and recordings; it still cannot act in or read an app its own lease does not name. The receipt has data.sharing and data.members (each name with opener, act or watch). " +
        "Works only under a scoped lease (pass its leaseId, or the last one this session began) on a host that serves shared agent screens: it goes through the runtime and is never run another way.",
      inputSchema: {
        sharing: z.enum(["private", "watch", "act"]),
        leaseId: z.string().optional(),
        screenId: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.layerShare(args)),
  );

  server.registerTool(
    "scout_computer_layer_close",
    {
      title: "Scout Computer · Close Agent Layer",
      description: "Close the Scout Computer agent layer, restore moved windows to their original frames, and remove the virtual display. " +
        "Under a scoped lease (pass its leaseId, or the last one this session began) this goes through the runtime to the lease's own agent screen and is never run another way.",
      inputSchema: { leaseId: z.string().optional(), screenId: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.layerClose(args)),
  );

  server.registerTool(
    "scout_computer_layer_status",
    {
      title: "Scout Computer · Agent Layer Status",
      description: "Read whether a Scout Computer agent layer is active: display id, bounds, PiP state, pause/takeover state, and windows on the layer. " +
        "Under a scoped lease (pass its leaseId, or the last one this session began) this goes through the runtime to the lease's own agent screen and is never run another way; the host's answer is under handoff.",
      inputSchema: { leaseId: z.string().optional(), screenId: z.string().optional() },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      const status = await client.layerStatus(args);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
        isError: false,
      };
    },
  );

  server.registerTool(
    "scout_computer_layer_snapshot",
    {
      title: "Scout Computer · Snapshot Agent Layer",
      description: "Write a PNG of what is currently on the Scout Computer agent layer from its running capture feed. " +
        "Under a scoped lease (pass its leaseId, or the last one this session began) this goes through the runtime to the lease's own agent screen and is never run another way.",
      inputSchema: {
        leaseId: z.string().optional(),
        screenId: z.string().optional(),
        windowId: z.number().int().positive().optional(),
        full: z.boolean().optional(),
        out: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.layerSnapshot(args)),
  );

  server.registerTool(
    "scout_computer_layer_pip",
    {
      title: "Scout Computer · Show Agent Layer Viewer",
      description: "Bring the Scout Computer agent layer picture-in-picture viewer back after the operator closed it. " +
        "Under a scoped lease (pass its leaseId, or the last one this session began) this goes through the runtime to the lease's own agent screen and is never run another way.",
      inputSchema: { leaseId: z.string().optional(), screenId: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.layerPip(args)),
  );

  server.registerTool(
    "scout_computer_windows",
    {
      title: "Scout Computer · List Windows",
      description: "List on-screen macOS windows for an app (by bundleId, app name, or pid), or list top-level window z-order when omitted.",
      inputSchema: {
        bundleId: z.string().optional(),
        app: z.string().optional(),
        pid: z.number().int().positive().optional(),
        raise: z.boolean().optional(),
        leaseId: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.listWindows(args)),
  );

  server.registerTool(
    "scout_computer_screenshot",
    {
      title: "Scout Computer · Screenshot",
      description: "Capture a native macOS screenshot of an app window, a screen region, or the whole screen via Scout Computer and return the saved PNG path.",
      inputSchema: {
        bundleId: z.string().optional(),
        app: z.string().optional(),
        pid: z.number().int().positive().optional(),
        windowId: z.number().int().positive().optional(),
        outputPath: z.string().optional(),
        leaseId: z.string().optional(),
        region: z.object({
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
        }).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.screenshot(args)),
  );

  server.registerTool(
    "scout_computer_focus",
    {
      title: "Scout Computer · Focus Window",
      description: "Launch or activate a macOS app, or raise and focus a specific window by title via Scout Computer.",
      inputSchema: {
        bundleId: z.string().optional(),
        app: z.string().optional(),
        pid: z.number().int().positive().optional(),
        title: z.string().optional(),
        launch: z.boolean().optional(),
        leaseId: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.focus(args)),
  );

  server.registerTool(
    "scout_computer_inspect",
    {
      title: "Scout Computer · Inspect Accessibility",
      description: "Inspect a macOS app's Accessibility UI tree via Scout Computer before acting.",
      inputSchema: {
        bundleId: z.string().optional(),
        app: z.string().optional(),
        pid: z.number().int().positive().optional(),
        leaseId: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.inspect(args)),
  );

  server.registerTool(
    "scout_computer_act",
    {
      title: "Scout Computer · Desktop Action",
      description:
        "Perform a native desktop action via Scout Computer (click, type, key, scroll, drag, ax_press, ax_set, ocr). Automatically uses blink acts when targeting an active agent layer; foreground input requires an approved drive lease and explicit target verification. " +
        "On a host with scoped leases, pass the leaseId from scout_computer_drive_begin: the act goes through the runtime, the host checks it against the lease, " +
        "and it answers lease_pending until the operator decides. Under such a lease type, key, ax_press and ax_set need a target app, and click, scroll and drag need a point; " +
        "an act the lease cannot carry is refused, not run another way, and once the operator stops or refuses the lease every act is refused until a new drive begin.",
      inputSchema: {
        kind: z.enum(["click", "type", "key", "scroll", "drag", "ax_press", "ax_set", "ocr"]),
        leaseId: z.string().optional(),
        bundleId: z.string().optional(),
        app: z.string().optional(),
        pid: z.number().int().positive().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        toX: z.number().optional(),
        toY: z.number().optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().optional(),
        text: z.string().optional(),
        key: z.string().optional(),
        modifiers: z.array(z.string()).optional(),
        title: z.string().optional(),
        role: z.string().optional(),
        value: z.string().optional(),
        imagePath: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (args) => {
      const target = args.bundleId || args.app || args.pid !== undefined
        ? { bundleId: args.bundleId, app: args.app, pid: args.pid }
        : undefined;
      return formatReceipt(await client.act({
        kind: args.kind,
        leaseId: args.leaseId,
        target,
        x: args.x,
        y: args.y,
        toX: args.toX,
        toY: args.toY,
        deltaX: args.deltaX,
        deltaY: args.deltaY,
        text: args.text,
        key: args.key,
        modifiers: args.modifiers,
        title: args.title,
        role: args.role,
        value: args.value,
        imagePath: args.imagePath,
      }));
    },
  );
}
