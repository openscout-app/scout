import type { ComputerActKind, ComputerReceipt } from "@openscout/protocol";
import {
  COMPUTER_RECORDING_CODECS,
  COMPUTER_RECORDING_FIDELITIES,
  COMPUTER_RECORDING_FPS,
  createScoutComputerClient,
  type ComputerRecordingCodec,
  type ComputerRecordingFidelity,
  type ComputerRecordingFps,
  type ScoutComputerClient,
  type ScoutComputerOptions,
} from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { runBrowserCommand } from "./browser.ts";
import { runComputerDoctorCommand } from "./computer-doctor.ts";
import { runComputerPolicyCommand } from "./computer-policy.ts";
import { COMPUTER_START_HINT, runComputerRestartCommand, runComputerStartCommand } from "./computer-start.ts";
import { runComputerVerifyCommand } from "./computer-verify.ts";
import type { ScoutCommandHandler } from "./index.ts";
import { runWmCommand } from "./wm.ts";

const COMPUTER_HELP = `scout computer — Scout Computer: computer use on this host, under a lease

Usage:
  scout computer status [--on <host>] [--json]
  scout computer start [--on <host>] [--no-wait] [--timeout <seconds>] [--json]
  scout computer restart [--timeout <seconds>] [--json]   Quit and start again, e.g. after granting Accessibility
  scout computer policy [show|check|allow|deny|remove|reset] [--json]
  scout computer doctor [--strict] [--json]
  scout computer drive status [--on <host>] [--json]
  scout computer drive wait --lease-id <id> [--drive-token <token>] [--timeout <seconds>] [--on <host>] [--json]
  scout computer drive begin [--wait [--timeout <seconds>]] --task <text> --targets <id,id,...> [--tiers read|act|read,act] [--screen agent|live]
                             [--agent <name>] [--mode background|attention]
                             [--join-screen <id> --join-role watch|act] [--on <host>] [--json]
  scout computer drive note <line> --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer drive release --lease-id <id> [--drive-token <token>] [--outcome done|failed|cancelled] [--summary <text>] [--on <host>] [--json]
  scout computer layer open --lease-id <id> [--drive-token <token>] [--apps <id,id,...> | --bundle-id <id>] [--width <n> --height <n>] [--no-pip] [--record [--fidelity compact|balanced|studio|master] [--codec h264|hevc|prores] [--fps 24|25|30|50|60]] [--sharing private|watch|act] [--on <host>] [--json]
  scout computer layer record <start|stop> --lease-id <id> [--drive-token <token>] [--screen-id <id>] [--fidelity compact|balanced|studio|master] [--codec h264|hevc|prores] [--fps 24|25|30|50|60] [--output <path>] [--on <host>] [--json]
  scout computer layer share --sharing private|watch|act --lease-id <id> [--drive-token <token>] [--screen-id <id>] [--on <host>] [--json]
  scout computer layer place --apps <id,id,...> --lease-id <id> [--drive-token <token>] [--screen-id <id>] [--on <host>] [--json]
  scout computer layer status --lease-id <id> --screen-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer layer snapshot --lease-id <id> [--drive-token <token>] [--screen-id <id>] [--window-id <n>] [--full] [--output <path>] [--on <host>] [--json]
  scout computer layer pip --lease-id <id> --screen-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer layer close --lease-id <id> --screen-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer windows [--on <host>] [--json]
  scout computer windows --bundle-id <id> | --pid <n> --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer screenshot --bundle-id <id> | --pid <n> [--window-id <n>] [--output <path>] --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer focus --bundle-id <id> | --pid <n> [--launch] --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer inspect --bundle-id <id> | --pid <n> --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer click --x <n> --y <n> [--count <1|2|3> | --double] [--button <left|right|center> | --right] --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer type <text> --bundle-id <id> | --pid <n> --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer key <key> [--modifiers <cmd,shift,...>] --bundle-id <id> | --pid <n> --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer scroll --x <n> --y <n> [--delta-y <n>] [--delta-x <n>] --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer drag --from-x <n> --from-y <n> --to-x <n> --to-y <n> --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer ocr --bundle-id <id> | --pid <n> --lease-id <id> [--drive-token <token>] [--on <host>] [--json]
  scout computer verify --url <url> [--expect <text>]... [--forbid <text>]... [--scroll <n>] [--bundle-id <id>] [--pip] [--out <dir>] [--show] [--json]
  scout computer verify --plan <verify.json> [--out <dir>] [--pip] [--show] [--json]
  scout computer browser <status|profiles|open|tabs|snapshot|click|fill|resize|screenshot|run|close> [options]
  scout computer wm <list|search|map|place|tile|stage|distribute|undo|run> [options]

Pass --on <host> to run Scout Computer commands on a trusted mesh machine
subject to that machine's computer policy.

Every command that reads or acts on an app goes through the Scout runtime under
a lease. Without one it is refused (scoped_lease_required). On a host whose
Scout Computer does not serve leases it is refused (host_agent_unsupported).
status, start, drive status and windows with no app need no lease.

click defaults to one left click. --double means --count 2; --right means --button right.

start launches ScoutComputer.app in the background without stealing focus and
waits for the host agent to connect.

drive begin --targets names what the run may touch: app bundle ids such as
com.apple.Safari, or agent-screen for the agent's own off-screen display.
--tiers is read (windows, UI tree, screenshots, ocr), act (pointer, keys, text)
or both; the default is read. --screen is agent (the default) or live, the
operator's screen. The answer says consent: active (use the lease now) or
consent: pending (the operator has been asked at the host; drive wait waits for
their answer on that lease). A lease that was refused, stopped or ended says so
and why, and is not asked for again.

drive begin also prints a drive token, once. Every later command for that
lease needs both:
  --lease-id <id> --drive-token <token>
or the token in the environment: SCOUT_DRIVE_TOKEN=<token>. The token is what
lets this lease be used; keep it out of logs and shared output.

drive note sets the lease's current activity line, shown to the operator in
the supervision HUD. Each note replaces the last one. Line breaks and control
characters become spaces; a line over 200 characters is trimmed.

screenshot captures one app's window; no lease covers a region or the whole
screen. focus launches an app or brings it forward. ocr reads the text in one
app's window. An app is named by its bundle id, not its display name: windows
with no app lists the bundle ids.

layer uses the lease's own agent screen. layer open --apps (or --bundle-id)
and layer place --apps name up to 4 apps by bundle id, each named on the
lease: all the open windows of those apps move to the agent's own screen, and
they go back when the run ends. layer open prints the screenId; layer status,
pip and close need --screen-id <id>.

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

/** Flags this command once took. Each is refused by name, so a script that still passes one is told what to do. */
const REMOVED_FLAGS: Readonly<Record<string, string>> = {
  app: "--app is not taken: an app is named by its bundle id, not its display name. Pass --bundle-id; scout computer windows with no target lists the bundle ids.",
  raise: "--raise is not taken: list windows without it, and bring an app forward with scout computer focus.",
  title: "--title is not taken: focus brings an app forward, not one window by title.",
  "pointer-control": "--pointer-control is not taken: name what the run may do with --targets and --tiers.",
  "window-title": "--window-title is not taken: layer open names apps by bundle id with --apps, and all their open windows move.",
  input: "--input is not taken: ocr reads an app's window. Name the app with --bundle-id or --pid.",
};

const BOOLEAN_FLAGS = new Set(["double", "right", "wait", "launch", "full", "no-pip", "pip", "record"]);

function parseArgs(args: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let help = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") { help = true; continue; }
    if (arg === "--json") continue;
    const removed = arg.startsWith("--") ? REMOVED_FLAGS[arg.slice(2).split("=")[0]!] : undefined;
    if (removed) throw new ScoutCliError(removed);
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

/**
 * One receipt for a begin that waited. The wait has the later word: a begin's
 * own consent, status and next step were true only until the operator answered.
 */
function mergeWaited(begun: ComputerReceipt, waited: ComputerReceipt): ComputerReceipt {
  const { consent: _consent, status: _status, next: _next, lease: _lease, driveToken, ...scope } = (begun.data ?? {}) as Record<string, unknown>;
  const answer = (waited.data ?? {}) as Record<string, unknown>;
  // A lease that is over takes no later command, so its token is not handed out.
  const over = !waited.ok && answer.ended === true;
  return {
    ...begun,
    ...waited,
    action: begun.action,
    data: { ...scope, ...(driveToken !== undefined && !over ? { driveToken } : {}), ...answer },
  };
}

export type ComputerCommandDeps = {
  browser?: ScoutCommandHandler;
  wm?: ScoutCommandHandler;
};

function extractOnHostFlag(args: string[]): { host?: string; rest: string[] } {
  let host: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      rest.push(...args.slice(i));
      break;
    }
    if (arg === "--on") {
      const next = args[i + 1];
      if (!next || next.startsWith("--") || !next.trim()) {
        throw new ScoutCliError("--on needs a mesh host name or node id");
      }
      host = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--on=")) {
      const value = arg.slice("--on=".length).trim();
      if (!value) throw new ScoutCliError("--on needs a mesh host name or node id");
      host = value;
      continue;
    }
    rest.push(arg);
  }
  return { host, rest };
}

// Each `scout computer` command is one process. A client made here is closed
// when the command ends, whether it answered or failed; a client the caller
// passed in stays the caller's.
export async function runComputerCommand(
  context: ScoutCommandContext,
  args: string[],
  client?: ScoutComputerClient,
  createClient: (options?: ScoutComputerOptions) => ScoutComputerClient = createScoutComputerClient,
  deps: ComputerCommandDeps = {},
): Promise<void> {
  if (args[0] === "browser") {
    return (deps.browser ?? runBrowserCommand)(context, args.slice(1));
  }
  if (args[0] === "wm") {
    return (deps.wm ?? runWmCommand)(context, args.slice(1));
  }
  const { host, rest } = extractOnHostFlag(args);
  if (client) return runComputerCommandWith(context, rest, client, host);
  const owned = createClient(host ? { host } : undefined);
  try {
    await runComputerCommandWith(context, rest, owned, host);
  } finally {
    owned.close?.();
  }
}

async function runComputerCommandWith(
  context: ScoutCommandContext,
  args: string[],
  client: ScoutComputerClient,
  remoteHost?: string,
): Promise<void> {
  /** --drive-token, else SCOUT_DRIVE_TOKEN. Used only together with --lease-id. */
  const driveToken = (flags: Record<string, string | boolean>): string | undefined =>
    strFlag(flags, "drive-token") ?? (context.env.SCOUT_DRIVE_TOKEN?.trim() || undefined);
  const subcommand = args[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    context.output.writeText(COMPUTER_HELP);
    return;
  }

  if (remoteHost && (subcommand === "restart" || subcommand === "policy" || subcommand === "doctor")) {
    throw new ScoutCliError(`scout computer ${subcommand} runs locally on this host; --on is not supported for ${subcommand}.`);
  }

  if (subcommand === "start") {
    return runComputerStartCommand(context, args.slice(1), client, remoteHost ? { remoteHost } : {});
  }
  if (subcommand === "restart") return runComputerRestartCommand(context, args.slice(1), client);
  if (subcommand === "policy") return runComputerPolicyCommand(context, args.slice(1));
  if (subcommand === "doctor") return runComputerDoctorCommand(context, args.slice(1), client);
  if (subcommand === "verify") return runComputerVerifyCommand(context, args.slice(1), client);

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
    const timeoutMs = flags.timeout === undefined ? undefined : Number(strFlag(flags, "timeout")) * 1000;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new ScoutCliError("--timeout must be positive seconds");
    }
    const wait = client.driveWait?.bind(client);
    if ((action === "wait" || flags.wait) && !wait) throw new ScoutCliError("This runtime does not support drive wait");
    if (action === "wait") {
      const leaseId = strFlag(flags, "lease-id");
      if (!leaseId) throw new ScoutCliError("scout computer drive wait requires --lease-id <id>");
      receipt = await wait!({ leaseId, driveToken: driveToken(flags), timeoutMs });
    } else if (action === "begin") {
      const task = strFlag(flags, "task") ?? positional.join(" ");
      if (!task) throw new ScoutCliError("scout computer drive begin requires --task <text>");
      const mode = strFlag(flags, "mode");
      const targets = strFlag(flags, "targets")?.split(",").map((entry) => entry.trim()).filter(Boolean);
      const tiers = strFlag(flags, "tiers")?.split(",").map((entry) => entry.trim()).filter(Boolean);
      if (tiers?.some((tier) => tier !== "read" && tier !== "act")) throw new ScoutCliError("--tiers must be read, act, or read,act");
      const screen = strFlag(flags, "screen");
      if (screen !== undefined && screen !== "agent" && screen !== "live") throw new ScoutCliError("--screen must be agent or live");
      const joinScreen = strFlag(flags, "join-screen");
      const joinRole = strFlag(flags, "join-role");
      if ((joinScreen === undefined) !== (joinRole === undefined)) throw new ScoutCliError("--join-screen and --join-role go together");
      if (joinRole !== undefined && joinRole !== "watch" && joinRole !== "act") throw new ScoutCliError("--join-role must be watch or act");
      // Without --targets the client refuses the begin (scoped_lease_required).
      receipt = await client.driveBegin({
        // One process per command: the token has to be printed to be usable later.
        ...(targets?.length ? { targets, revealDriveToken: true } : {}),
        ...(tiers?.length ? { tiers: tiers as Array<"read" | "act"> } : {}),
        ...(screen ? { screen } : {}),
        ...(joinScreen && joinRole ? { joinScreen, joinRole } : {}),
        task,
        agent: strFlag(flags, "agent"),
        mode: mode === "attention" ? "attention" : "background",
      });
      const data = receipt.data as Record<string, unknown> | undefined;
      if (flags.wait && receipt.ok && receipt.leaseId && data?.consent !== "active") {
        const token = data?.driveToken;
        const waited = await wait!({ leaseId: receipt.leaseId, driveToken: typeof token === "string" ? token : undefined, timeoutMs });
        receipt = mergeWaited(receipt, waited);
      }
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
      throw new ScoutCliError(`unknown drive subcommand: ${action} (try: status|begin|wait|note|release)`);
    }
    if (context.output.mode === "json") {
      context.output.writeValue(receipt, () => "");
    } else if (receipt.ok) {
      const data = receipt.data as { truncated?: boolean; consent?: unknown; next?: unknown; driveToken?: unknown } | undefined;
      const trimmed = action === "note" && data?.truncated === true;
      const begun = action === "begin"
        ? [
            typeof data?.consent === "string" ? ` · consent: ${data.consent}` : "",
            typeof data?.next === "string" ? `\n${data.next}` : "",
            typeof data?.driveToken === "string"
              ? `\ndrive token: ${data.driveToken}\nShown once. Later commands need: --lease-id ${receipt.leaseId ?? "<id>"} --drive-token <token> (or SCOUT_DRIVE_TOKEN=<token>).`
              : "",
          ].join("")
        : "";
      context.output.writeText(
        `${receipt.action}: ok${receipt.leaseId ? ` · ${receipt.leaseId}` : ""}${trimmed ? " · trimmed to 200 characters" : ""}${begun}`,
      );
    } else {
      const token = (receipt.data as { driveToken?: unknown } | undefined)?.driveToken;
      if (action === "begin" && typeof token === "string") {
        context.output.writeText(`lease: ${receipt.leaseId}\ndrive token: ${token}`);
      }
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
    const { positional, flags } = parseArgs(args.slice(2));
    const layerLeaseId = strFlag(flags, "lease-id");
    const layerRef = layerLeaseId
      ? { leaseId: layerLeaseId, ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}), ...(strFlag(flags, "screen-id") ? { screenId: strFlag(flags, "screen-id") } : {}) }
      : {};
    const sharing = strFlag(flags, "sharing");
    if (sharing !== undefined && sharing !== "private" && sharing !== "watch" && sharing !== "act") throw new ScoutCliError("--sharing must be private, watch or act");
    if (sharing !== undefined && action !== "open" && action !== "share") throw new ScoutCliError("--sharing goes with layer open or layer share");
    const parseRecordingFlags = () => {
      const fidelityRaw = strFlag(flags, "fidelity");
      if (fidelityRaw !== undefined && !(COMPUTER_RECORDING_FIDELITIES as readonly string[]).includes(fidelityRaw)) {
        throw new ScoutCliError(`--fidelity must be ${COMPUTER_RECORDING_FIDELITIES.join(", ")}`);
      }
      const codecRaw = strFlag(flags, "codec");
      if (codecRaw !== undefined && !(COMPUTER_RECORDING_CODECS as readonly string[]).includes(codecRaw)) {
        throw new ScoutCliError(`--codec must be ${COMPUTER_RECORDING_CODECS.join(", ")}`);
      }
      const fpsVal = numFlag(flags, "fps");
      if (fpsVal !== undefined && !(COMPUTER_RECORDING_FPS as readonly number[]).includes(fpsVal)) {
        throw new ScoutCliError(`--fps must be one of ${COMPUTER_RECORDING_FPS.join(", ")}`);
      }
      return {
        ...(fidelityRaw ? { fidelity: fidelityRaw as ComputerRecordingFidelity } : {}),
        ...(codecRaw ? { codec: codecRaw as ComputerRecordingCodec } : {}),
        ...(fpsVal !== undefined ? { fps: fpsVal as ComputerRecordingFps } : {}),
      };
    };
    if (action === "status") {
      const status = await client.layerStatus(layerRef);
      const why = typeof status.handoff?.error === "string" ? `\n${status.handoff.error}` : "";
      context.output.writeValue(status, () => `active: ${status.active ? "yes" : "no"}${why}`);
      return;
    }
    let receipt;
    if (action === "open") {
      for (const gone of ["pid", "window-id"]) {
        if (flags[gone] !== undefined) throw new ScoutCliError(`--${gone} is not taken by layer open: name apps by bundle id with --apps, and all their open windows move.`);
      }
      const rec = parseRecordingFlags();
      receipt = await client.layerOpen({
        bundleId: strFlag(flags, "bundle-id"),
        width: numFlag(flags, "width"),
        height: numFlag(flags, "height"),
        pip: flags["no-pip"] ? false : flags.pip ? true : undefined,
        ...(flags.record ? { record: true } : {}),
        ...rec,
        ...layerRef,
        ...(strFlag(flags, "apps") ? { apps: strFlag(flags, "apps")!.split(",").map((app) => app.trim()).filter(Boolean) } : {}),
        ...(sharing ? { sharing } : {}),
      });
    } else if (action === "record") {
      const recAction = positional[0];
      if (recAction !== "start" && recAction !== "stop") {
        throw new ScoutCliError("layer record needs start or stop");
      }
      const rec = parseRecordingFlags();
      receipt = await client.layerRecord({
        action: recAction,
        ...(recAction === "start" ? rec : {}),
        ...(recAction === "stop" ? { out: strFlag(flags, "output") ?? strFlag(flags, "out") } : {}),
        ...layerRef,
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
      throw new ScoutCliError(`unknown layer subcommand: ${action} (try: open|record|share|place|close|status|snapshot|pip)`);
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
    pid: numFlag(flags, "pid"),
  };

  if (subcommand === "status") {
    const status = await client.status();
    const payload = !status.agentConnected ? { ...status, startHint: COMPUTER_START_HINT } : status;
    context.output.writeValue(payload, () => [
      `available: ${status.available ? "yes" : "no"}`,
      `agent: ${status.agentConnected ? "connected" : "offline"}`,
      status.driveState ? `drive: ${status.driveState}${status.activeLeaseId ? ` (${status.activeLeaseId})` : ""}` : null,
      status.permissions?.accessibility ? `accessibility: ${status.permissions.accessibility}` : null,
      status.permissions?.screenRecording ? `screenRecording: ${status.permissions.screenRecording}` : null,
      status.reason ? `note: ${status.reason}` : null,
      !status.agentConnected ? `next: ${COMPUTER_START_HINT}` : null,
    ].filter(Boolean).join("\n"));
    return;
  }

  const flaggedLeaseId = strFlag(flags, "lease-id");
  const leased = flaggedLeaseId ? { leaseId: flaggedLeaseId, ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}) } : {};
  let receipt;
  if (subcommand === "windows") {
    receipt = await client.listWindows({ ...target, ...leased });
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
      launch: Boolean(flags.launch),
    });
  } else if (subcommand === "inspect") {
    receipt = await client.inspect({ ...target, ...leased });
  } else if (subcommand === "click" || subcommand === "type" || subcommand === "key" || subcommand === "scroll" || subcommand === "drag" || subcommand === "ocr") {
    const kind = subcommand as ComputerActKind;
    const hasTarget = Boolean(target.bundleId || target.pid !== undefined);
    const leaseId = strFlag(flags, "lease-id");
    const payload: Parameters<ScoutComputerClient["act"]>[0] = {
      kind,
      ...(leaseId ? { leaseId, ...(driveToken(flags) ? { driveToken: driveToken(flags) } : {}) } : {}),
      ...(hasTarget ? { target } : {}),
    };
    if (kind === "click") {
      if (typeof flags.double === "string" || typeof flags.right === "string") {
        throw new ScoutCliError("--double and --right do not take values");
      }
      const count = numFlag(flags, "count");
      const button = strFlag(flags, "button");
      if (count !== undefined && count !== 1 && count !== 2 && count !== 3) {
        throw new ScoutCliError("--count must be 1, 2, or 3");
      }
      if (button !== undefined && button !== "left" && button !== "right" && button !== "center") {
        throw new ScoutCliError("--button must be left, right, or center");
      }
      if (flags.double && count !== undefined && count !== 2) throw new ScoutCliError("--double conflicts with --count");
      if (flags.right && button !== undefined && button !== "right") throw new ScoutCliError("--right conflicts with --button");
      if (flags.double || count !== undefined) payload.clickCount = flags.double ? 2 : count;
      if (flags.right || button !== undefined) payload.button = flags.right ? "right" : button;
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
    } else if (kind === "ocr" && positional.length) {
      throw new ScoutCliError("ocr reads an app's window, not an image file: name the app with --bundle-id or --pid.");
    }
    receipt = await client.act(payload);
  } else {
    throw new ScoutCliError(`unknown computer subcommand: ${subcommand} (try: scout computer status|start|doctor|drive|layer|windows|screenshot|focus|inspect|click|type|key|scroll|drag|ocr|browser|wm)`);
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
