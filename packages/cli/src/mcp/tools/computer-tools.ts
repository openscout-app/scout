import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { ComputerReceipt } from "@openscout/protocol";
import { readCapturePreview, SCOUT_VIEWPORT_TOOL_META, type ScoutArtifactPreviewResult } from "../mcp-apps.ts";
import { COMPUTER_START_HINT } from "../../lib/core/computer.ts";
import { deferred, lazyClient } from "../lazy.ts";

const computerUse = deferred(() => import("@openscout/runtime/computer-use"));
type ScoutComputerClient = ReturnType<Awaited<ReturnType<typeof computerUse>>["createScoutComputerClient"]>;

/** This machine's client, so there is no `remoteHost`. */
export const createLocalComputerClient = () => lazyClient<Omit<ScoutComputerClient, "currentLease">>(
  async () => (await computerUse()).createScoutComputerClient(),
  { remoteHost: undefined },
);

const LEASED = " Needs a scoped lease: pass its leaseId, or leave it out to use the last one this session began. Without a lease the call is refused (scoped_lease_required). " +
  "Receipts under a lease have data.leaseTime: idleSecondsLeft, maximumSecondsLeft, and keptAlive (recording, in_use or false). " +
  "This session keeps its own leases alive while a recording runs or while it keeps using them; a lease still ends at its maximum duration, when released, or when the operator stops it.";

/**
 * A tool's inputs, closed: a key the tool does not take fails the call before
 * the client is asked, and is named. An input that a tool once took changes
 * what the call means, so it gets its own sentence and is never dropped.
 */
function inputs<Shape extends z.ZodRawShape>(shape: Shape, removed: Readonly<Record<string, string>> = {}) {
  return z.strictObject(shape, {
    error: (issue) => issue.code === "unrecognized_keys"
      ? `${(issue.keys as string[]).map((key) => removed[key] ?? `${key} is not an input of this tool.`).join(" ")} Nothing was run. (invalid_params)`
      : undefined,
  });
}

const REMOVED_APP_NAME = "app is not taken: an app is named by its bundle id, not its display name. Pass bundleId; scua_windows with no arguments lists the bundle ids.";
const REMOVED_LAYER_TARGET = "is not taken: name apps by bundle id with apps (or bundleId), and all their open windows move.";

function formatReceipt(receipt: ComputerReceipt) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(receipt, null, 2) }],
    isError: !receipt.ok,
  };
}

function extractCapturePath(receipt: ComputerReceipt): string | null {
  // A successful local copy supersedes the original runtime path.
  if (typeof receipt.outputPath === "string" && receipt.outputPath.trim()) return receipt.outputPath.trim();
  const data = receipt.data as Record<string, unknown> | undefined;
  for (const key of ["path", "outputPath", "out", "file", "filePath"]) {
    if (typeof data?.[key] === "string" && data[key].trim()) return data[key].trim();
  }
  return null;
}

const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** A standard MCP image block of the preview, so clients without MCP Apps still show the capture. */
function previewImageContent(preview: ScoutArtifactPreviewResult | null) {
  if (!preview?.ok || preview.kind !== "image" || !preview.dataUri) return [];
  const match = /^data:([^;,]+);base64,(.+)$/.exec(preview.dataUri);
  if (!match || !INLINE_IMAGE_MIMES.has(match[1]!)) return [];
  return [{ type: "image" as const, data: match[2]!, mimeType: match[1]! }];
}

async function formatCaptureReceipt(
  client: ScoutComputerClient,
  kind: "screenshot" | "layer_snapshot",
  receipt: ComputerReceipt,
  context: Record<string, unknown> = {},
) {
  const capturePath = receipt.ok ? extractCapturePath(receipt) : null;
  const preview = capturePath && !client.remoteHost ? await readCapturePreview(capturePath) : null;
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(receipt, null, 2) },
      ...previewImageContent(preview),
    ],
    structuredContent: {
      kind,
      ok: receipt.ok,
      receipt,
      capturePath,
      preview: preview?.ok ? preview : undefined,
      ...context,
    },
    isError: !receipt.ok,
  };
}

/**
 * Register the Scout Computer MCP tools (`scua_*`) on the Scout MCP
 * server. Each tool that reads or acts on an app goes through the Scout
 * runtime under a scoped lease.
 */
export function registerComputerTools(
  server: McpServer,
  client: ScoutComputerClient,
): void {
  server.registerTool(
    "scua_status",
    {
      title: "Scout Computer · Status",
      description: "Check whether Scout Computer is reachable on this host, the drive state and active lease, and macOS Accessibility / Screen Recording permissions. Scout Computer starts automatically on demand on your first authorized call (or run `scout computer start` in the CLI). Needs no lease.",
      inputSchema: inputs({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: SCOUT_VIEWPORT_TOOL_META,
    },
    async () => {
      const status = await client.status();
      const payload = !status.agentConnected ? { ...status, startHint: COMPUTER_START_HINT } : status;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
        structuredContent: { kind: "computer_status", status: payload },
        isError: !status.available,
      };
    },
  );

  server.registerTool(
    "scua_drive_begin",
    {
      title: "Scout Computer · Begin Drive Lease",
      description:
        "Begin a scoped lease: announce that Scout is driving this host, show the agent identity and task in the Scout Computer supervision HUD, and name what the run may touch. " +
        "targets is required: app bundle ids such as com.apple.Safari, or \"agent-screen\" for the agent's own off-screen display. Without targets the call is refused (scoped_lease_required). " +
        "tiers is read (windows, UI tree, screenshots, ocr), act (pointer, keys, text) or both; the default is read. screen is agent (the default) or live, the operator's screen. " +
        "The receipt has data.consent: active means the lease can be used now; " +
        "pending means the operator has been asked at the host, and each call answers lease_pending until they decide. " +
        "On a host whose Scout Computer does not serve leases the call is refused (host_agent_unsupported). " +
        "To join another agent's screen instead of opening one, pass joinScreen (that screen's id) and joinRole (watch or act) together, with targets that name agent-screen and tiers read or act to watch, act to act. " +
        "A join cannot have any-app in targets: name each app by bundle id. " +
        "The screen's opener will see what an acting joiner puts there, in its snapshots and recordings; it still cannot act in or read an app its own lease does not name. " +
        "The operator is asked at the host unless they have always allowed that join. A watcher sees everything on the screen. Joining gives no app: this lease must name each app it acts in. " +
        "Once the join is active the receipt (or scua_drive_status) has screenId and joinRole, and the layer tools use that screen. " +
        "A join works only on a host that serves shared agent screens; anywhere else it is refused and no lease is begun.",
      inputSchema: inputs({
        task: z.string().min(1),
        agent: z.string().optional(),
        mode: z.enum(["background", "attention"]).optional(),
        sessionId: z.string().optional(),
        project: z.string().optional(),
        watchBundleId: z.string().optional(),
        targets: z.array(z.string().min(1).max(255)).min(1).max(32),
        tiers: z.array(z.enum(["read", "act"])).max(2).optional(),
        screen: z.enum(["agent", "live"]).optional(),
        joinScreen: z.string().min(1).max(128).optional(),
        joinRole: z.enum(["watch", "act"]).optional(),
      }, {
        pointerControl: "pointerControl is not taken: name what the run may do with targets and tiers.",
        showSupervisionLabel: "showSupervisionLabel is not taken: the supervision HUD always names the run.",
        attentionApproval: "attentionApproval is not taken: the operator is asked at the host.",
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.driveBegin(args)),
  );

  server.registerTool(
    "scua_drive_wait",
    {
      title: "Scout Computer · Wait For Lease Consent",
      description:
        "Wait (bounded, up to 90s) for the operator to accept or refuse a pending drive lease started with scua_drive_begin. " +
        "Returns active as soon as the operator approves, lease_pending (retryable) if still waiting when timeoutMs elapses, or a terminal refusal if denied or expired. Never approves or renews a lease.",
      inputSchema: inputs({
        leaseId: z.string().min(1).optional(),
        timeoutMs: z.number().int().min(250).max(90_000).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(
      client.driveWait
        ? await client.driveWait(args)
        : { source: "scout-computer", ok: false, action: "drive_wait", error: "driveWait is not implemented by this client.", data: { code: "host_agent_unsupported" }, at: Date.now() },
    ),
  );

  server.registerTool(
    "scua_drive_release",
    {
      title: "Scout Computer · Release Drive Lease",
      description: "Give control back to the operator and record a terminal outcome on a lease this session began with scua_drive_begin. Do not call this for internal browser supervision leases returned by scua_browser_open; scua_browser_close releases those automatically.",
      inputSchema: inputs({
        leaseId: z.string().min(1),
        outcome: z.enum(["done", "failed", "cancelled"]).optional(),
        summary: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.driveRelease(args)),
  );

  server.registerTool(
    "scua_drive_status",
    {
      title: "Scout Computer · Drive Status",
      description: "Read active and recently completed Scout Computer leases through the Scout runtime. Needs no lease.",
      inputSchema: inputs({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: SCOUT_VIEWPORT_TOOL_META,
    },
    async () => {
      const status = await client.driveStatus();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
        structuredContent: { kind: "drive_status", driveStatus: status },
        isError: !status.connected,
      };
    },
  );

  server.registerTool(
    "scua_drive_note",
    {
      title: "Scout Computer · Drive Note",
      description:
        "Set the lease's current activity line (keep it under 80 characters), shown to the operator in the floating Scout Computer supervision HUD. " +
        "Each note replaces the previous one; it is not appended to a log. Needs an active lease: pass its leaseId, or leave it out to use the last one this session began. " +
        "Line breaks and control characters become spaces, and a line over 200 characters is trimmed (the receipt then has data.truncated: true and the stored line).",
      inputSchema: inputs({
        line: z.string().min(1),
        leaseId: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.driveNote(args)),
  );

  server.registerTool(
    "scua_layer_open",
    {
      title: "Scout Computer · Open Agent Layer",
      description: "Open the lease's own agent screen: a private virtual display, with a small PiP viewer, where Scout works off the operator's screen." + LEASED +
        " apps (or bundleId) names up to 4 apps by bundle id, each of which the lease must name: all the open windows of those apps move to the agent's own screen, " +
        "and they go back when the run ends. Without apps the screen opens empty. " +
        "profile names a Scout browser profile (such as agent-browser) whose browser is already running: only that browser process moves, never the operator's own instance of the same app; the lease must name its app (data.apps shows which). " +
        "sharing says who else may use the screen: private (the default), watch (other agents may watch) or act (other agents may watch or act). It works only on a host that serves shared agent screens; anywhere else it is refused. " +
        "record: true starts recording the screen as soon as it opens (the lease needs the act tier); data.recordingPath is where the .mov is written. " +
        "Pass fidelity (compact, balanced, studio, master) or explicit codec (h264, hevc, prores) and fps (24, 25, 30, 50, 60) with record: true to choose memory/size vs smoothness. " +
        "Stop it with scua_layer_record action stop, which returns the finished file.",
      inputSchema: inputs({
        leaseId: z.string().optional(),
        apps: z.array(z.string().min(1)).max(4).optional(),
        profile: z.string().min(1).optional(),
        sharing: z.enum(["private", "watch", "act"]).optional(),
        record: z.boolean().optional(),
        fidelity: z.enum(["compact", "balanced", "studio", "master"]).optional(),
        codec: z.enum(["h264", "hevc", "prores"]).optional(),
        fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).optional(),
        bundleId: z.string().optional(),
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        pip: z.boolean().optional(),
      }, {
        pid: `pid ${REMOVED_LAYER_TARGET}`,
        windowId: `windowId ${REMOVED_LAYER_TARGET}`,
        windowTitle: `windowTitle ${REMOVED_LAYER_TARGET}`,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.layerOpen(args)),
  );

  server.registerTool(
    "scua_layer_place",
    {
      title: "Scout Computer · Place Apps On Agent Screen",
      description:
        "Move apps onto the lease's agent screen. All the open windows of the named apps move to the agent's own screen, and they go back when the run ends. " +
        "apps is 1 to 4 bundle ids; the lease must name each one and agent-screen, and include the act tier. " +
        "profile names a running Scout browser profile (such as agent-browser) instead of, or as well as, apps: only that browser process moves, never the operator's own instance of the same app." + LEASED +
        " Until data.apps shows an app onScreen, acts on that app are refused.",
      inputSchema: inputs({
        apps: z.array(z.string().min(1)).min(1).max(4).optional(),
        profile: z.string().min(1).optional(),
        leaseId: z.string().optional(),
        screenId: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(args.apps?.length || args.profile
      ? await client.layerPlace(args)
      : { source: "scout-computer", ok: false, action: "layer_place", error: "pass apps (1 to 4 bundle ids) or profile. Nothing was run.", data: { code: "invalid_params" }, at: Date.now() }),
  );

  server.registerTool(
    "scua_layer_share",
    {
      title: "Scout Computer · Share Agent Screen",
      description:
        "Change who else may use the agent screen this lease opened: private (nobody), watch (other agents may watch) or act (other agents may watch or act). " +
        "Only the lease that opened the screen may change it. Lowering the level to private removes every agent that joined; lowering it to watch makes every acting agent a watcher; in both cases the windows they placed go back first. Raising it adds nobody: " +
        "another agent joins with its own scua_drive_begin (joinScreen, joinRole), and the operator is asked. " +
        "The screen's opener will see what an acting joiner puts there, in its snapshots and recordings; it still cannot act in or read an app its own lease does not name. The receipt has data.sharing and data.members (each name with opener, act or watch). " +
        "Works only on a host that serves shared agent screens." + LEASED,
      inputSchema: inputs({
        sharing: z.enum(["private", "watch", "act"]),
        leaseId: z.string().optional(),
        screenId: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.layerShare(args)),
  );

  server.registerTool(
    "scua_layer_close",
    {
      title: "Scout Computer · Close Agent Layer",
      description: "Close the lease's agent screen: the windows moved there go back, and the virtual display is removed." + LEASED,
      inputSchema: inputs({ leaseId: z.string().optional(), screenId: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.layerClose(args)),
  );

  server.registerTool(
    "scua_layer_status",
    {
      title: "Scout Computer · Agent Layer Status",
      description: "Read whether the lease's agent screen is open. The host's answer (sharing, members, what is on the screen) is under handoff; when the call is refused, handoff has error and code." + LEASED,
      inputSchema: inputs({ leaseId: z.string().optional(), screenId: z.string().optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      const status = await client.layerStatus(args);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(status, null, 2) }],
        isError: typeof status.handoff?.error === "string",
      };
    },
  );

  server.registerTool(
    "scua_layer_snapshot",
    {
      title: "Scout Computer · Snapshot Agent Layer",
      description: "Write a PNG of what is currently on the lease's agent screen, from its running capture feed." + LEASED,
      inputSchema: inputs({
        leaseId: z.string().optional(),
        screenId: z.string().optional(),
        windowId: z.number().int().positive().optional(),
        full: z.boolean().optional(),
        out: z.string().optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
      _meta: SCOUT_VIEWPORT_TOOL_META,
    },
    async (args) => formatCaptureReceipt(client, "layer_snapshot", await client.layerSnapshot(args), {
      leaseId: args.leaseId,
      screenId: args.screenId,
      windowId: args.windowId,
    }),
  );

  server.registerTool(
    "scua_layer_record",
    {
      title: "Scout Computer · Record Agent Layer",
      description:
        "Record the lease's agent screen to a .mov. action start begins recording the open screen (or open one with scua_layer_open record: true); " +
        "pass fidelity (compact, balanced, studio, master) or explicit codec (h264, hevc, prores) and fps (24, 25, 30, 50, 60) on start to trade file size and memory against smoothness. " +
        "action stop ends it, waits for the movie to be finished, and returns its path in data.recordingPath (and outputPath). " +
        "No recording id is needed: a lease has one agent screen and one screen recording. " +
        "out (on stop) copies the finished movie to a path you choose; without it, the path returned is a file on this host that this session can read. " +
        "While a recording runs this session keeps the lease alive, so a long recording does not end at the idle limit; it still ends at the lease's maximum duration, on scua_layer_close, or when the operator stops the lease, " +
        "and the next call then says so and gives the movie's path. The lease needs agent-screen in targets and the act tier." + LEASED,
      inputSchema: inputs({
        action: z.enum(["start", "stop"]),
        fidelity: z.enum(["compact", "balanced", "studio", "master"]).optional(),
        codec: z.enum(["h264", "hevc", "prores"]).optional(),
        fps: z.union([z.literal(24), z.literal(25), z.literal(30), z.literal(50), z.literal(60)]).optional(),
        out: z.string().min(1).optional(),
        leaseId: z.string().optional(),
        screenId: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      if (args.out && args.action !== "stop") {
        return formatReceipt({ source: "scout-computer", ok: false, action: "layer_record_start", error: "out is taken on stop, where the finished movie is copied to it. Nothing was run. (invalid_params)", data: { code: "invalid_params" }, at: Date.now() });
      }
      if ((args.fidelity !== undefined || args.codec !== undefined || args.fps !== undefined) && args.action !== "start") {
        return formatReceipt({ source: "scout-computer", ok: false, action: "layer_record_stop", error: "fidelity, codec, and fps are taken on start, not stop. Nothing was run. (invalid_params)", data: { code: "invalid_params" }, at: Date.now() });
      }
      return formatReceipt(await client.layerRecord(args));
    },
  );

  server.registerTool(
    "scua_layer_pip",
    {
      title: "Scout Computer · Show Agent Layer Viewer",
      description: "Bring the agent screen's picture-in-picture viewer back after the operator closed it." + LEASED,
      inputSchema: inputs({ leaseId: z.string().optional(), screenId: z.string().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.layerPip(args)),
  );

  server.registerTool(
    "scua_windows",
    {
      title: "Scout Computer · List Windows",
      description: "With no app: the host's top-level window order, which needs no lease. With an app (bundleId or pid): that app's on-screen windows. The window order lists each bundle id." + LEASED,
      inputSchema: inputs({
        bundleId: z.string().optional(),
        pid: z.number().int().positive().optional(),
        leaseId: z.string().optional(),
      }, {
        app: REMOVED_APP_NAME,
        raise: "raise is not taken: list windows without it, and bring an app forward with scua_focus.",
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.listWindows(args)),
  );

  server.registerTool(
    "scua_screenshot",
    {
      title: "Scout Computer · Screenshot",
      description: "Capture one app's window (bundleId or pid; windowId for one window) and return the saved PNG path. No lease covers a region or the whole screen, so name an app." + LEASED,
      inputSchema: inputs({
        bundleId: z.string().optional(),
        pid: z.number().int().positive().optional(),
        windowId: z.number().int().positive().optional(),
        outputPath: z.string().optional(),
        leaseId: z.string().optional(),
      }, {
        app: REMOVED_APP_NAME,
        region: "region is not taken: a screenshot is of one app's window, and no lease covers a region of the screen.",
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false },
      _meta: SCOUT_VIEWPORT_TOOL_META,
    },
    async (args) => formatCaptureReceipt(client, "screenshot", await client.screenshot(args), {
      bundleId: args.bundleId,
      pid: args.pid,
      windowId: args.windowId,
      leaseId: args.leaseId,
    }),
  );

  server.registerTool(
    "scua_focus",
    {
      title: "Scout Computer · Focus Window",
      description: "Launch a macOS app (launch with bundleId), bring an app forward, or raise one existing window by windowId (from scua_windows)." + LEASED,
      inputSchema: inputs({
        bundleId: z.string().optional(),
        pid: z.number().int().positive().optional(),
        windowId: z.number().int().positive().optional(),
        launch: z.boolean().optional(),
        leaseId: z.string().optional(),
      }, {
        app: REMOVED_APP_NAME,
        title: "title is not taken: focus brings an app forward, not one window by title.",
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => formatReceipt(await client.focus(args)),
  );

  server.registerTool(
    "scua_inspect",
    {
      title: "Scout Computer · Inspect Accessibility",
      description: "Inspect a macOS app's Accessibility UI tree (optionally scoped to one existing windowId from scua_windows) before acting." + LEASED,
      inputSchema: inputs({
        bundleId: z.string().optional(),
        pid: z.number().int().positive().optional(),
        windowId: z.number().int().positive().optional(),
        leaseId: z.string().optional(),
      }, { app: REMOVED_APP_NAME }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (args) => formatReceipt(await client.inspect(args)),
  );

  server.registerTool(
    "scua_act",
    {
      title: "Scout Computer · Desktop Action",
      description:
        "Act on an app under a scoped lease: click, type, key, scroll, drag, ax_press, ax_set, or ocr (read the text in the app's window). " +
        "Pass the leaseId from scua_drive_begin, or leave it out to use the last one this session began. The host checks each act against the lease, " +
        "and it answers lease_pending until the operator decides. type, key, ax_press, ax_set and ocr need a target app (bundleId or pid, plus optional windowId from scua_windows to target one exact window), and click, scroll and drag need a point. " +
        "For click and scroll, x and y default to global CG display coordinates (frame.x + relX, frame.y + relY); pass coordinateSpace: \"windowLocal\" with windowId to use window-local coordinates. " +
        "Without a lease the act is refused (scoped_lease_required), an act the lease cannot carry is refused, and once the operator stops or refuses the lease every act is refused until a new drive begin.",
      inputSchema: inputs({
        kind: z.enum(["click", "type", "key", "scroll", "drag", "ax_press", "ax_set", "ocr"]),
        leaseId: z.string().optional(),
        bundleId: z.string().optional(),
        pid: z.number().int().positive().optional(),
        windowId: z.number().int().positive().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        clickCount: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional().describe("Click only: 1 (default), 2 for double, or 3 for triple."),
        button: z.enum(["left", "right", "center"]).optional().describe("Click only; defaults to left."),
        coordinateSpace: z.enum(["global", "windowLocal"]).optional(),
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
      }, {
        app: REMOVED_APP_NAME,
        imagePath: "imagePath is not taken: ocr reads an app's window, so name the app with bundleId or pid.",
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (args) => {
      const target = args.bundleId || args.pid !== undefined
        ? { bundleId: args.bundleId, pid: args.pid }
        : undefined;
      return formatReceipt(await client.act({
        kind: args.kind,
        leaseId: args.leaseId,
        target,
        windowId: args.windowId,
        x: args.x,
        y: args.y,
        clickCount: args.clickCount,
        button: args.button,
        coordinateSpace: args.coordinateSpace,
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
      }));
    },
  );
}
