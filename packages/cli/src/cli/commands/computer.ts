import type { ComputerActKind } from "@openscout/protocol";
import { createScoutComputerClient, type ScoutComputerClient } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const COMPUTER_HELP = `scout computer — Scout Computer native desktop automation (macOS)

Usage:
  scout computer status [--json]
  scout computer drive status [--json]
  scout computer drive begin --task <text> [--agent <name>] [--mode background|attention] [--pointer-control]
                             [--targets <id,id,...>] [--tiers read|act|read,act] [--screen agent|live]
                             [--join-screen <id> --join-role watch|act] [--json]
  scout computer drive note <line> [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer drive release --lease-id <id> [--drive-token <token>] [--outcome done|failed|cancelled] [--summary <text>] [--json]
  scout computer layer open [--bundle-id <id> | --pid <n>] [--window-id <n>] [--window-title <text>] [--width <n> --height <n>] [--no-pip] [--lease-id <id> [--drive-token <token>] [--apps <id,id,...>] [--sharing private|watch|act]] [--json]
  scout computer layer share --sharing private|watch|act --lease-id <id> [--drive-token <token>] [--screen-id <id>] [--json]
  scout computer layer place --apps <id,id,...> --lease-id <id> [--drive-token <token>] [--screen-id <id>] [--json]
  scout computer layer status [--lease-id <id> [--drive-token <token>] [--screen-id <id>]] [--json]
  scout computer layer snapshot [--window-id <n>] [--full] [--output <path>] [--lease-id <id> [--drive-token <token>] [--screen-id <id>]] [--json]
  scout computer layer pip [--lease-id <id> [--drive-token <token>] [--screen-id <id>]] [--json]
  scout computer layer close [--lease-id <id> [--drive-token <token>] [--screen-id <id>]] [--json]
  scout computer windows [--bundle-id <id> | --app <name> | --pid <n>] [--raise] [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer screenshot [--bundle-id <id> | --app <name> | --pid <n>] [--window-id <n>] [--output <path>] [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer focus [--bundle-id <id> | --app <name> | --pid <n>] [--title <title>] [--launch] [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer inspect [--bundle-id <id> | --app <name> | --pid <n>] [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer click --x <n> --y <n> [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer type <text> [--bundle-id <id> | --app <name> | --pid <n>] [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer key <key> [--modifiers <cmd,shift,...>] [--bundle-id <id> | --app <name> | --pid <n>] [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer scroll [--delta-y <n>] [--delta-x <n>] [--x <n>] [--y <n>] [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer drag --from-x <n> --from-y <n> --to-x <n> --to-y <n> [--lease-id <id> [--drive-token <token>]] [--json]
  scout computer ocr <imagePath> [--json]

drive note sets the active drive's current activity line, shown to the operator
in the supervision HUD. Each note replaces the last one. Line breaks and control
characters become spaces; a line over 200 characters is trimmed.

drive begin --targets names what the run may touch: app bundle ids such as
com.apple.Safari, or agent-screen for the agent's own off-screen display.
--tiers is read (windows, UI tree, screenshots), act (pointer, keys, text) or
both; the default is read. --screen is agent (the default) or live, the
operator's screen. When the host's Scout Computer and runtime support scoped
leases, the answer says consent: active (use the lease now) or consent: pending
(the operator has been asked at the host; each act answers pending until they
decide). On an older host these three options are not applied, and the answer
says so.

A lease begun with --targets on such a host also prints a drive token, once.
Every later command for that lease needs both:
  --lease-id <id> --drive-token <token>
or the token in the environment: SCOUT_DRIVE_TOKEN=<token>. The token is what
lets this lease be used; keep it out of logs and shared output.

layer with --lease-id uses that lease's own agent screen, through the runtime.
layer open --apps (or --bundle-id) and layer place --apps name up to 4 apps by
bundle id, each named on the lease: all the open windows of those apps move to
the agent's own screen, and they go back when the run ends. --pid, --window-id
and --window-title are not taken there. layer open prints the screenId; layer
status, pip and close need --screen-id <id> with --lease-id.

layer open --sharing says who else may use the screen: private (the default),
watch (other agents may watch) or act (other agents may watch or act).
layer share changes the level later; only the lease that opened the screen may.
Lowering it removes or demotes the agents that joined, and their windows go back.
A second agent joins with drive begin --join-screen <screenId> --join-role
watch|act, with --targets that name agent-screen and --tiers read or act to
watch, act to act. A join cannot have any-app in --targets: name each app.
The operator is asked at the host unless they have always allowed that join.
A watcher sees everything on the screen. Joining gives no app: the
joiner's own lease must name each app it acts in. The screen's opener will
see what an acting joiner puts there, in its snapshots and recordings; it still
cannot act in or read an app its own lease does not name. The screen closes for
everyone when its opener's lease ends. These need a host whose Scout Computer
serves shared agent screens; on any other host they are refused.`;

const BOOLEAN_FLAGS = new Set(["raise", "launch", "pointer-control", "full", "no-pip", "pip"]);

function parseArgs(args: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let help = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") { help = true; continue; }
    if (arg === "--json") continue;
    if (arg.startsWith("--") && BOOLEAN_FLAGS.has(arg.slice(2))) {
      flags[arg.slice(2)] = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const next = args[i + 1];
        if (!next || next.startsWith("--")) throw new ScoutCliError(`${arg} needs a value`);
        flags[arg.slice(2)] = next;
        i += 1;
      }
      continue;
    }
    positional.push(arg);
  }
  return { positional, flags, help };
}

function numFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = flags[key];
  if (typeof raw !== "string") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new ScoutCliError(`--${key} must be a number`);
  return parsed;
}

function strFlag(flags: Record<string, string | boolean>, key: string): string | undefined {
  const raw = flags[key];
  return typeof raw === "string" ? raw : undefined;
}

// Each `scout computer` command is one process. The client keeps a WebSocket
// to the Scout Computer agent open for its lifetime, and an open socket keeps
// the process alive after the answer is printed. A client made here is closed
// when the command ends; a client the caller passed in stays the caller's.
//
// One exception: a `drive begin` that the runtime did not serve begins its
// lease on this command's own socket, and the agent ends a lease when its
// socket closes. That command leaves the client open, so the process stays and
// holds the lease, and says so on stderr.
export async function runComputerCommand(
  context: ScoutCommandContext,
  args: string[],
  client?: ScoutComputerClient,
  createClient: () => ScoutComputerClient = createScoutComputerClient,
): Promise<void> {
  if (client) return runComputerCommandWith(context, args, client);
  const owned = createClient();
  let holdsLease = false;
  try {
    await runComputerCommandWith(context, args, owned);
    holdsLease = owned.holdsOwnSocketLease?.() === true;
  } finally {
    if (!holdsLease) owned.close?.();
  }
  if (holdsLease) context.stderr(OWN_SOCKET_LEASE_NOTICE);
}

export const OWN_SOCKET_LEASE_NOTICE =
  "This process holds the drive lease until it is stopped: release it with `scout computer drive release --lease-id <id>` or stop this process.";

async function runComputerCommandWith(
  context: ScoutCommandContext,
  args: string[],
  client: ScoutComputerClient,
): Promise<void> {
  /** --drive-token, else SCOUT_DRIVE_TOKEN. Used only together with --lease-id. */
  const driveToken = (flags: Record<string, string | boolean>): string | undefined =>
    strFlag(flags, "drive-token") ?? (context.env.SCOUT_DRIVE_TOKEN?.trim() || undefined);
  const subcommand = args[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    context.output.writeText(COMPUTER_HELP);
    return;
  }

  if (subcommand === "drive") {
    const action = args[1];
    if (!action || action === "--help" || action === "-h") {
      context.output.writeText(COMPUTER_HELP);
      return;
    }
    const { positional, flags } = parseArgs(args.slice(2));
    if (action === "status") {
      const status = await client.driveStatus();
      context.output.writeValue(status, () => [
        `connected: ${status.connected ? "yes" : "no"}`,
        `state: ${status.state}`,
        `leases: ${status.leases.length}`,
      ].join("\n"));
      return;
    }
    let receipt;
    if (action === "begin") {
      const task = strFlag(flags, "task") ?? positional.join(" ");
      if (!task) throw new ScoutCliError("scout computer drive begin requires --task <text>");
      const mode = strFlag(flags, "mode");
      const targets = strFlag(flags, "targets")?.split(",").map((entry) => entry.trim()).filter(Boolean);
      const tiers = strFlag(flags, "tiers")?.split(",").map((entry) => entry.trim()).filter(Boolean);
      if (tiers?.some((tier) => tier !== "read" && tier !== "act")) throw new ScoutCliError("--tiers must be read, act, or read,act");
      const screen = strFlag(flags, "screen");
      if (screen !== undefined && screen !== "agent" && screen !== "live") throw new ScoutCliError("--screen must be agent or live");
      if ((tiers?.length || screen) && !targets?.length) throw new ScoutCliError("--tiers and --screen need --targets <bundle ids or agent-screen>");
      const joinScreen = strFlag(flags, "join-screen");
      const joinRole = strFlag(flags, "join-role");
      if ((joinScreen === undefined) !== (joinRole === undefined)) throw new ScoutCliError("--join-screen and --join-role go together");
      if (joinRole !== undefined && joinRole !== "watch" && joinRole !== "act") throw new ScoutCliError("--join-role must be watch or act");
      if (joinScreen && !targets?.length) throw new ScoutCliError("--join-screen needs --targets that name agent-screen: a join works only under a scoped lease");
      receipt = await client.driveBegin({
        // One process per command: the token has to be printed to be usable later.
        ...(targets?.length ? { targets, revealDriveToken: true } : {}),
        ...(tiers?.length ? { tiers: tiers as Array<"read" | "act"> } : {}),
        ...(screen ? { screen } : {}),
        ...(joinScreen && joinRole ? { joinScreen, joinRole } : {}),
        task,
        agent: strFlag(flags, "agent"),
        mode: mode === "attention" ? "attention" : "background",
        pointerControl: Boolean(flags["pointer-control"]),
      });
    } else if (action === "release") {
      const leaseId = strFlag(flags, "lease-id") ?? positional[0];
      if (!leaseId) throw new ScoutCliError("scout computer drive release requires --lease-id <id>");
      receipt = await client.driveRelease({
        leaseId,
        ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}),
        outcome: strFlag(flags, "outcome"),
        summary: strFlag(flags, "summary"),
      });
    } else if (action === "note") {
      const line = positional.join(" ") || strFlag(flags, "line");
      if (!line) throw new ScoutCliError("scout computer drive note requires a status line");
      receipt = await client.driveNote({ line, leaseId: strFlag(flags, "lease-id"), ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}) });
    } else {
      throw new ScoutCliError(`unknown drive subcommand: ${action} (try: status|begin|note|release)`);
    }
    if (context.output.mode === "json") {
      context.output.writeValue(receipt, () => "");
    } else if (receipt.ok) {
      const data = receipt.data as { truncated?: boolean; consent?: unknown; next?: unknown; note?: unknown; driveToken?: unknown } | undefined;
      const trimmed = action === "note" && data?.truncated === true;
      const begun = action === "begin"
        ? [
            typeof data?.consent === "string" ? ` · consent: ${data.consent}` : "",
            typeof data?.next === "string" ? `\n${data.next}` : "",
            typeof data?.driveToken === "string"
              ? `\ndrive token: ${data.driveToken}\nShown once. Later commands need: --lease-id ${receipt.leaseId ?? "<id>"} --drive-token <token> (or SCOUT_DRIVE_TOKEN=<token>).`
              : "",
            typeof data?.note === "string" ? `\n${data.note}` : "",
          ].join("")
        : "";
      context.output.writeText(
        `${receipt.action}: ok${receipt.leaseId ? ` · ${receipt.leaseId}` : ""}${trimmed ? " · trimmed to 200 characters" : ""}${begun}`,
      );
    } else {
      throw new ScoutCliError(receipt.error ?? `computer drive ${action} failed`);
    }
    return;
  }

  if (subcommand === "layer") {
    const action = args[1];
    if (!action || action === "--help" || action === "-h") {
      context.output.writeText(COMPUTER_HELP);
      return;
    }
    const { flags } = parseArgs(args.slice(2));
    const layerLeaseId = strFlag(flags, "lease-id");
    const layerRef = layerLeaseId
      ? { leaseId: layerLeaseId, ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}), ...(strFlag(flags, "screen-id") ? { screenId: strFlag(flags, "screen-id") } : {}) }
      : {};
    if (strFlag(flags, "apps") && !layerLeaseId) throw new ScoutCliError("--apps needs --lease-id: apps are named only under a scoped lease");
    const sharing = strFlag(flags, "sharing");
    if (sharing !== undefined && sharing !== "private" && sharing !== "watch" && sharing !== "act") throw new ScoutCliError("--sharing must be private, watch or act");
    if (sharing !== undefined && action !== "open" && action !== "share") throw new ScoutCliError("--sharing goes with layer open or layer share");
    if (sharing !== undefined && !layerLeaseId) throw new ScoutCliError("--sharing needs --lease-id: an agent screen is shared only under a scoped lease");
    if (action === "status") {
      const status = await client.layerStatus(layerRef);
      context.output.writeValue(status, () => `active: ${status.active ? "yes" : "no"}${status.pid ? ` (pid ${status.pid})` : ""}`);
      return;
    }
    let receipt;
    if (action === "open") {
      receipt = await client.layerOpen({
        bundleId: strFlag(flags, "bundle-id"),
        pid: numFlag(flags, "pid"),
        width: numFlag(flags, "width"),
        height: numFlag(flags, "height"),
        pip: flags["no-pip"] ? false : flags.pip ? true : undefined,
        windowId: numFlag(flags, "window-id"),
        windowTitle: strFlag(flags, "window-title"),
        owner: "detached",
        ...layerRef,
        ...(layerLeaseId && strFlag(flags, "apps") ? { apps: strFlag(flags, "apps")!.split(",").map((app) => app.trim()).filter(Boolean) } : {}),
        ...(sharing ? { sharing } : {}),
      });
    } else if (action === "share") {
      if (!sharing) throw new ScoutCliError("layer share needs --sharing private|watch|act");
      receipt = await client.layerShare({ sharing, ...layerRef });
    } else if (action === "place") {
      const apps = (strFlag(flags, "apps") ?? "").split(",").map((app) => app.trim()).filter(Boolean);
      if (!apps.length) throw new ScoutCliError("layer place needs --apps <id,id,...>");
      receipt = await client.layerPlace({ apps, ...layerRef });
    } else if (action === "close") {
      receipt = await client.layerClose(layerRef);
    } else if (action === "snapshot") {
      receipt = await client.layerSnapshot({
        windowId: numFlag(flags, "window-id"),
        full: Boolean(flags.full),
        out: strFlag(flags, "output") ?? strFlag(flags, "out"),
        ...layerRef,
      });
    } else if (action === "pip") {
      receipt = await client.layerPip(layerRef);
    } else {
      throw new ScoutCliError(`unknown layer subcommand: ${action} (try: open|share|place|close|status|snapshot|pip)`);
    }
    if (context.output.mode === "json") {
      context.output.writeValue(receipt, () => "");
    } else if (receipt.ok) {
      const detail = receipt.outputPath ?? (receipt.data ? JSON.stringify(receipt.data) : "");
      context.output.writeText(`${receipt.action}: ok${detail ? ` · ${detail}` : ""}`);
    } else {
      throw new ScoutCliError(receipt.error ?? `computer layer ${action} failed`);
    }
    return;
  }

  const { positional, flags, help } = parseArgs(args.slice(1));
  if (help) {
    context.output.writeText(COMPUTER_HELP);
    return;
  }

  const target = {
    bundleId: strFlag(flags, "bundle-id"),
    app: strFlag(flags, "app"),
    pid: numFlag(flags, "pid"),
  };

  if (subcommand === "status") {
    const status = await client.status();
    context.output.writeValue(status, () => [
      `available: ${status.available ? "yes" : "no"}`,
      `agent: ${status.agentConnected ? "connected" : "offline"} (${status.agentUrl})`,
      status.binaryPath ? `binary: ${status.binaryPath}` : null,
      status.driveState ? `drive: ${status.driveState}${status.activeLeaseId ? ` (${status.activeLeaseId})` : ""}` : null,
      status.layer ? `layer: ${status.layer.active ? `active (pid ${status.layer.pid})` : "inactive"}` : null,
      status.permissions?.accessibility ? `accessibility: ${status.permissions.accessibility}` : null,
      status.permissions?.screenRecording ? `screenRecording: ${status.permissions.screenRecording}` : null,
      status.reason ? `note: ${status.reason}` : null,
    ].filter(Boolean).join("\n"));
    return;
  }

  const flaggedLeaseId = strFlag(flags, "lease-id");
  const leased = flaggedLeaseId ? { leaseId: flaggedLeaseId, ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}) } : {};
  let receipt;
  if (subcommand === "windows") {
    receipt = await client.listWindows({ ...target, raise: Boolean(flags.raise), ...leased });
  } else if (subcommand === "screenshot") {
    receipt = await client.screenshot({
      ...target,
      ...leased,
      windowId: numFlag(flags, "window-id"),
      outputPath: strFlag(flags, "output"),
    });
  } else if (subcommand === "focus") {
    receipt = await client.focus({
      ...target,
      ...leased,
      title: strFlag(flags, "title"),
      launch: Boolean(flags.launch),
    });
  } else if (subcommand === "inspect") {
    receipt = await client.inspect({ ...target, ...leased });
  } else if (subcommand === "click" || subcommand === "type" || subcommand === "key" || subcommand === "scroll" || subcommand === "drag" || subcommand === "ocr") {
    const kind = subcommand as ComputerActKind;
    const hasTarget = Boolean(target.bundleId || target.app || target.pid !== undefined);
    const leaseId = strFlag(flags, "lease-id");
    const payload: Parameters<ScoutComputerClient["act"]>[0] = {
      kind,
      ...(leaseId ? { leaseId, ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}) } : {}),
      ...(hasTarget ? { target } : {}),
    };
    if (kind === "click") {
      payload.x = numFlag(flags, "x");
      payload.y = numFlag(flags, "y");
    } else if (kind === "type") {
      payload.text = positional.join(" ") || strFlag(flags, "text");
    } else if (kind === "key") {
      payload.key = positional[0] || strFlag(flags, "key");
      const mods = strFlag(flags, "modifiers")?.split(",").map((s) => s.trim()).filter(Boolean);
      if (mods?.length) payload.modifiers = mods;
    } else if (kind === "scroll") {
      payload.deltaX = numFlag(flags, "delta-x");
      payload.deltaY = numFlag(flags, "delta-y");
      payload.x = numFlag(flags, "x");
      payload.y = numFlag(flags, "y");
    } else if (kind === "drag") {
      payload.x = numFlag(flags, "from-x") ?? numFlag(flags, "x");
      payload.y = numFlag(flags, "from-y") ?? numFlag(flags, "y");
      payload.toX = numFlag(flags, "to-x");
      payload.toY = numFlag(flags, "to-y");
    } else if (kind === "ocr") {
      payload.imagePath = positional[0] || strFlag(flags, "input");
    }
    receipt = await client.act(payload);
  } else {
    throw new ScoutCliError(`unknown computer subcommand: ${subcommand} (try: scout computer status|drive|layer|windows|screenshot|focus|inspect|click|type|key|scroll|drag|ocr)`);
  }

  if (context.output.mode === "json") {
    context.output.writeValue(receipt, () => "");
  } else if (receipt.ok) {
    const detail = receipt.outputPath ?? (receipt.data ? JSON.stringify(receipt.data) : "");
    context.output.writeText(`${receipt.action}: ok${detail ? ` · ${detail}` : ""}`);
  } else {
    throw new ScoutCliError(receipt.error ?? `computer ${subcommand} failed`);
  }
}
