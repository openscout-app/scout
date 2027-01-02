import {
  BROWSER_ADAPTER_IDS,
  validateBrowserTabId,
  validateBrowserUrl,
  type BrowserActionKind,
  type BrowserActionRequest,
  type BrowserAdapterId,
  type BrowserProfileScope,
  type BrowserScreenSpace,
  type BrowserSurfaceMode,
} from "@openscout/protocol";
import {
  createDefaultBrowserRouter,
  type BrowserRouter,
  type ScoutProfileSetupReport,
} from "@openscout/runtime/browser-use";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

import { defaultScoutProfileSetup, executeBrowser, readiness, statusAdapters, type Readiness, type ScoutProfileSetupRunner } from "../../lib/browser-setup.ts";
export { companionFolder, type ScoutProfileSetupRunner } from "../../lib/browser-setup.ts";

const BROWSER_HELP = `scout browser — Scout Computer's real non-headless browser surface (normal Chrome, companion, Safari, browser-use)

Usage:
  scout browser status [--json]
  scout browser profiles [--json]
  scout browser setup [--dry-run] [--repair] [--profile <dir>] [--json]
  scout browser open <url> [--direct | --screen <agent|live>] [--no-pip] [--profile <name>] [--profile-scope <scout-scoped|personal|managed>] [--allow-personal-profile] [--adapter <id>] [--mode <companion|managed|regular|remote>] [--new-tab] [--background] [--allow-origin <origin>] [--json]
  scout browser tabs [--profile <name>] [--adapter <id>] [--json]
  scout browser snapshot [--profile <name>] [--tab <id>] [--adapter <id>] [--url <url>] [--json]
  scout browser click <selector-or-label> [--label <text>] [--profile <name>] [--adapter <id>] [--json]
  scout browser fill <selector-or-label> <text> [--label <text>] [--profile <name>] [--adapter <id>] [--json]
  scout browser resize [--width <n> --height <n>] [--mobile] [--reset] [--profile <name>] [--adapter <id>] [--json]
  scout browser screenshot [--output <path>] [--profile <name>] [--tab <id>] [--adapter <id>] [--url <url>] [--json]
  scout browser run <goal> [--adapter <id>] [--allow-origin <origin>] [--json]
  scout browser close [--scope <tab|browser>] [--profile <name>] [--tab <id>] [--adapter <id>] [--json]

Adapters (default order: scout-companion -> scout-desktop -> scout-native -> scout-safari -> browser-use):
  scout-desktop     Browser tabs in Scout Desktop, over the app's local relay (the person sees and can take over).
  scout-native      Opens pages in normal Google Chrome (--mode regular): the Scout profile by default, or a personal profile with --allow-personal-profile. Also isolated managed CDP when a separate Chromium-family browser happens to be installed (optional).
  scout-companion   Scout Browser Companion extension: drives the Chrome profile it is installed and set up in (the Scout profile, or one of yours on purpose). Regular-mode actions go to it when it is connected there.
  scout-safari      Direct macOS Safari tab control and DOM inspection (CSS selectors only; requires Safari Developer > Allow JavaScript from Apple Events).
  browser-use       External browser-use CLI behind Scout's lease and origin policy.

Normal Chrome (two modes):
  Scout profile     Default. A dedicated 'Scout' profile inside Chrome's own User Data folder, next to your profiles.
                    The Scout Browser Companion extension, installed in that profile only, drives its tabs.
  Your profile      Only on purpose: --profile <Default|Profile N> with --allow-personal-profile (or a personal-profile lease),
                    and only in a profile where you installed the extension and chose "This is my own profile". No cookies are copied.
  Scout never launches Google Chrome with a separate --user-data-dir: that takes over Chrome's Dock icon.

Setup (once):
  \`scout browser setup --dry-run\` checks Chrome, the Scout profile, the companion bridge and the extension, and changes nothing.
  \`scout browser setup\` finds or creates Scout, prepares Companion and waits up to two minutes for pairing.
  Use --repair after removing the profile or extension to prepare it again despite a previous connection.
  Confirm the intended profile and allowed origins. Enable Companion only in that profile.
  On macOS, SCOUT_BROWSER_COMPANION_STORE_ID opts into a per-user Web Store install offer.
  Until then, open still works in the Scout profile; snapshot, click and the rest say what is missing.

Profiles:
  \`scout browser profiles\` lists normal Chrome profiles (scout-scoped vs personal) alongside any isolated managed Chrome profiles.

Screen / direct mode:
  Managed Chrome uses Scout Computer's off-screen agent screen by default. With Scout Computer offline it runs directly instead, and says so.
  \`--screen agent\` requires the agent screen: the action runs there or not at all.
  If the operator refuses, has not answered, or has the screen, the action is not run in either case.
  Pass \`--direct\` (alias for \`--screen live\`) or set \`SCOUT_BROWSER_SCREEN=live\` to drive Chrome directly over CDP without Scout Computer.`;

function isAdapterId(value: string): value is BrowserAdapterId {
  return (BROWSER_ADAPTER_IDS as readonly string[]).includes(value);
}

function isSurfaceMode(value: string): value is BrowserSurfaceMode {
  return value === "companion" || value === "managed" || value === "regular" || value === "remote";
}

function isProfileScope(value: string): value is BrowserProfileScope {
  return value === "scout-scoped" || value === "personal" || value === "managed";
}

function parseFlags(args: string[]): {
  positional: string[];
  adapter?: BrowserAdapterId;
  mode?: BrowserSurfaceMode;
  screen?: BrowserScreenSpace;
  pip?: boolean;
  profile?: string;
  profileScope?: BrowserProfileScope;
  allowPersonalProfile?: boolean;
  url?: string;
  tabId?: string;
  label?: string;
  outputPath?: string;
  width?: number;
  height?: number;
  mobile?: boolean;
  reset?: boolean;
  background?: boolean;
  newTab?: boolean;
  scope?: "tab" | "browser";
  allowOrigins: string[];
  dryRun: boolean;
  repair: boolean;
  help: boolean;
} {
  const positional: string[] = [];
  const allowOrigins: string[] = [];
  let adapter: BrowserAdapterId | undefined;
  let mode: BrowserSurfaceMode | undefined;
  let screen: BrowserScreenSpace | undefined;
  let direct: boolean | undefined;
  let pip: boolean | undefined;
  let profile: string | undefined;
  let profileScope: BrowserProfileScope | undefined;
  let allowPersonalProfile: boolean | undefined;
  let url: string | undefined;
  let tabId: string | undefined;
  let label: string | undefined;
  let outputPath: string | undefined;
  let width: number | undefined;
  let height: number | undefined;
  let mobile: boolean | undefined;
  let reset: boolean | undefined;
  let background: boolean | undefined;
  let newTab: boolean | undefined;
  let scope: "tab" | "browser" | undefined;
  let dryRun = false;
  let repair = false;
  let help = false;

  const takeValue = (index: number, flag: string): [string, number] => {
    const raw = args[index] ?? "";
    const eq = raw.indexOf("=");
    if (eq >= 0) return [raw.slice(eq + 1), index];
    const next = args[index + 1];
    if (!next) throw new ScoutCliError(`${flag} needs a value`);
    return [next, index + 1];
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") { help = true; continue; }
    if (arg === "--json") continue;
    if (arg === "--repair") { repair = true; continue; }
    if (arg === "--dry-run") { dryRun = true; continue; }
    if (arg === "--mobile") { mobile = true; continue; }
    if (arg === "--reset") { reset = true; continue; }
    if (arg === "--background") { background = true; continue; }
    if (arg === "--new-tab") { newTab = true; continue; }
    if (arg === "--no-pip") { pip = false; continue; }
    if (arg === "--pip") { pip = true; continue; }
    if (arg === "--direct") { direct = true; continue; }
    if (arg === "--allow-personal-profile") { allowPersonalProfile = true; continue; }
    if (arg === "--profile-scope" || arg.startsWith("--profile-scope=")) {
      const [val, next] = takeValue(i, "--profile-scope");
      i = next;
      if (!isProfileScope(val)) throw new ScoutCliError(`unknown profile scope: ${val} (expected scout-scoped|personal|managed)`);
      profileScope = val;
      continue;
    }
    if (arg === "--screen" || arg.startsWith("--screen=")) {
      const [val, next] = takeValue(i, "--screen");
      i = next;
      if (val !== "agent" && val !== "live") throw new ScoutCliError(`unknown browser screen: ${val} (expected agent|live)`);
      screen = val;
      continue;
    }
    if (arg === "--adapter" || arg.startsWith("--adapter=")) {
      const [val, next] = takeValue(i, "--adapter");
      i = next;
      if (!isAdapterId(val)) throw new ScoutCliError(`unknown browser adapter: ${val} (expected ${BROWSER_ADAPTER_IDS.join("|")})`);
      adapter = val;
      continue;
    }
    if (arg === "--mode" || arg.startsWith("--mode=")) {
      const [val, next] = takeValue(i, "--mode");
      i = next;
      if (!isSurfaceMode(val)) throw new ScoutCliError(`unknown browser mode: ${val} (expected companion|managed|regular|remote)`);
      mode = val;
      continue;
    }
    if (arg === "--profile" || arg.startsWith("--profile=")) {
      const [val, next] = takeValue(i, "--profile");
      i = next;
      profile = val;
      continue;
    }
    if (arg === "--url" || arg.startsWith("--url=")) {
      const [val, next] = takeValue(i, "--url");
      i = next;
      url = val;
      continue;
    }
    if (arg === "--tab" || arg.startsWith("--tab=")) {
      const [val, next] = takeValue(i, "--tab");
      i = next;
      const validatedTabId = validateBrowserTabId(val);
      if (!validatedTabId.ok) throw new ScoutCliError(validatedTabId.error);
      tabId = validatedTabId.tabId;
      continue;
    }
    if (arg === "--label" || arg.startsWith("--label=")) {
      const [val, next] = takeValue(i, "--label");
      i = next;
      label = val;
      continue;
    }
    if (arg === "--output" || arg.startsWith("--output=")) {
      const [val, next] = takeValue(i, "--output");
      i = next;
      outputPath = val;
      continue;
    }
    if (arg === "--width" || arg.startsWith("--width=")) {
      const [val, next] = takeValue(i, "--width");
      i = next;
      width = Number(val);
      continue;
    }
    if (arg === "--height" || arg.startsWith("--height=")) {
      const [val, next] = takeValue(i, "--height");
      i = next;
      height = Number(val);
      continue;
    }
    if (arg === "--scope" || arg.startsWith("--scope=")) {
      const [val, next] = takeValue(i, "--scope");
      i = next;
      if (val !== "tab" && val !== "browser") throw new ScoutCliError(`unknown close scope: ${val} (expected tab|browser)`);
      scope = val;
      continue;
    }
    if (arg === "--allow-origin" || arg.startsWith("--allow-origin=")) {
      const [val, next] = takeValue(i, "--allow-origin");
      i = next;
      allowOrigins.push(val);
      continue;
    }
    if (arg.startsWith("--")) throw new ScoutCliError(`unknown option for scout browser: ${arg}`);
    positional.push(arg);
  }
  if (direct) {
    if (screen === "agent") {
      throw new ScoutCliError("--direct cannot be combined with --screen agent");
    }
    screen = "live";
  }
  return { positional, adapter, mode, screen, pip, profile, profileScope, allowPersonalProfile, url, tabId, label, outputPath, width, height, mobile, reset, background, newTab, scope, allowOrigins, dryRun, repair, help };
}

function renderReadiness(report: Readiness): string {
  return [
    "Working: " + (report.working.join("; ") || "none"),
    "Not working: " + (report.notWorking.join("; ") || "none"),
    report.autoFixed.length && "Auto-fixed: " + report.autoFixed.join("; "),
    report.needsApproval.length && "Needs approval: " + report.needsApproval.join("; "),
    report.next && "Next: " + report.next,
  ].filter(Boolean).join("\n");
}

function renderStatusReport(report: ScoutProfileSetupReport, summary: Readiness): string {
  if (summary.recommendedAdapter) {
    const others = summary.readyAdapters.slice(1);
    const extra = others.length ? ` (also available: ${others.join(", ")})` : "";
    return `Browser ready: ${summary.recommendedAdapter}${extra}\n${renderReadiness(summary)}`;
  }
  return renderSetupReport(report, summary);
}

function renderSetupReport(report: ScoutProfileSetupReport, summary: Readiness): string {
  const state = report.ok ? "is ready to drive"
    : report.steps.some(step => step.status === "disconnected") ? "is disconnected"
    : report.steps.some(step => step.status === "not_set_up") ? "needs a profile choice"
    : "is unavailable";
  return `${report.dryRun ? "Dry run: " : ""}Chrome profile '${report.profileDirectory}' ${state}\n${renderReadiness(summary)}`;
}

export async function runBrowserCommand(
  context: ScoutCommandContext,
  args: string[],
  providedRouter?: BrowserRouter,
  setupScoutProfile: ScoutProfileSetupRunner = defaultScoutProfileSetup,
): Promise<void> {
  const router = providedRouter ?? createDefaultBrowserRouter();
  // A supplied router may target a different host; do not repair this host for it.
  const prepare = providedRouter && setupScoutProfile === defaultScoutProfileSetup
    ? () => setupScoutProfile({ dryRun: true }) : setupScoutProfile;
  const execute = (request: BrowserActionRequest) => executeBrowser(router, request, prepare);
  const subcommand = args[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    context.output.writeText(BROWSER_HELP);
    return;
  }

  const parsed = parseFlags(args.slice(1));
  if (parsed.repair && subcommand !== "setup") throw new ScoutCliError("--repair requires browser setup");
  if (parsed.help) {
    context.output.writeText(BROWSER_HELP);
    return;
  }

  const driverId = context.env.SCOUT_AGENT_ID?.trim() || "scout-cli";

  if (subcommand === "status") {
    const adapters = statusAdapters(await router.health());
    const lease = router.currentLease();
    const setup = await setupScoutProfile({ dryRun: true });
    const summary = readiness(adapters, setup);
    context.output.writeValue({ adapters, lease, setup, readiness: summary }, () => renderStatusReport(setup, summary));
    return;
  }

  if (subcommand === "setup") {
    const report = await setupScoutProfile({
      dryRun: parsed.dryRun, profile: parsed.profile,
      ...(parsed.repair ? { repair: true } : {}),
      ...(!parsed.dryRun && context.output.mode !== "json" ? { guide: (message: string) => context.output.writeText(message) } : {}),
    });
    const summary = readiness(await router.health(), report);
    context.output.writeValue({ ...report, readiness: summary }, () => renderSetupReport(report, summary));
    if (!report.ok && !report.dryRun) process.exitCode = 1;
    return;
  }

  if (subcommand === "profiles") {
    const receipt = await execute({
      action: "profiles",
      driverId,
      adapter: parsed.adapter ?? "scout-native",
    });
    const data = receipt.data as { profiles?: Array<{ profileScope?: string }>; next?: string } | undefined;
    if (data?.profiles && !parsed.adapter) {
      const paired = (await router.health()).find(a => a.id === "scout-companion")?.profiles?.find(p => p.profileScope === "scout-scoped");
      if (paired && !data.profiles.some(p => p.profileScope === "scout-scoped")) data.profiles.push(paired);
    }
    context.output.writeValue(receipt, () => {
      const profiles = (receipt.data as {
        profiles?: Array<{ name: string; source: string; mode?: string; profileScope?: string; directory?: string; active?: boolean; cdpPort?: number }>;
      } | undefined)?.profiles ?? [];
      const listing = profiles.length
        ? profiles.map((p) => {
            const modeTag = p.mode ?? "managed";
            const tags = [
              modeTag,
              p.profileScope && p.profileScope !== modeTag ? p.profileScope : null,
              p.source,
              p.directory && p.directory !== p.name ? `dir=${p.directory}` : null,
              p.active ? (p.cdpPort ? `active:${p.cdpPort}` : "last-used") : null,
            ].filter(Boolean).join(", ");
            return `${p.name} (${tags})`;
          }).join("\n")
        : data?.next ? "Chrome profile inventory unavailable." : "No Chrome profiles found.";
      return [receipt.readiness && renderReadiness(receipt.readiness), listing].filter(Boolean).join("\n");
    });
    return;
  }

  const actionMap: Record<string, BrowserActionKind> = {
    open: "open",
    tabs: "tabs",
    snapshot: "snapshot",
    click: "click",
    fill: "fill",
    resize: "resize",
    screenshot: "screenshot",
    run: "goal",
    close: "close",
  };
  const action = actionMap[subcommand];
  if (!action) {
    throw new ScoutCliError(`unknown browser subcommand: ${subcommand} (try: scout browser status|profiles|setup|open|tabs|snapshot|click|fill|resize|screenshot|run|close)`);
  }

  const request: BrowserActionRequest = {
    action,
    driverId,
    adapter: parsed.adapter,
    mode: parsed.mode,
    screen: parsed.screen,
    pip: parsed.pip,
    profile: parsed.profile,
    profileScope: parsed.profileScope,
    allowPersonalProfile: parsed.allowPersonalProfile,
    url: parsed.url,
    tabId: parsed.tabId,
    label: parsed.label,
    outputPath: parsed.outputPath,
    reset: parsed.reset,
    background: parsed.background,
    newTab: parsed.newTab,
    viewport: parsed.width && parsed.height
      ? { width: parsed.width, height: parsed.height, mobile: parsed.mobile }
      : undefined,
    scope: parsed.scope,
    policy: parsed.allowOrigins.length ? { allowOrigins: parsed.allowOrigins } : undefined,
  };

  if (action === "open") {
    const url = parsed.positional[0] ?? parsed.url;
    if (!url) throw new ScoutCliError("scout browser open requires a <url>");
    const validated = validateBrowserUrl(url);
    if (!validated.ok) throw new ScoutCliError(validated.error);
    request.url = validated.url;
  } else if (request.url) {
    const validated = validateBrowserUrl(request.url);
    if (!validated.ok) throw new ScoutCliError(validated.error);
    request.url = validated.url;
  }
  if (action === "click") {
    const selector = parsed.positional[0];
    if (!selector && !parsed.label) throw new ScoutCliError("scout browser click requires a <selector> or --label");
    request.selector = selector;
  } else if (action === "fill") {
    const selector = parsed.positional[0];
    const text = parsed.positional.slice(1).join(" ");
    if ((!selector && !parsed.label) || !text) throw new ScoutCliError("scout browser fill requires <selector> <text>");
    request.selector = selector;
    request.text = text;
  } else if (action === "goal") {
    const goal = parsed.positional.join(" ");
    if (!goal) throw new ScoutCliError("scout browser run requires a <goal>");
    request.goal = goal;
  }

  const receipt = await execute(request);
  if (context.output.mode === "json") {
    context.output.writeValue(receipt, () => "");
    if (!receipt.ok) process.exitCode = 1;
  } else if (receipt.ok) {
    const detail = [receipt.adapter, receipt.url, receipt.title, receipt.artifactPath].filter(Boolean).join(" · ");
    const next = receipt.readiness && renderReadiness(receipt.readiness);
    const { delivery, requestedScreen, reason } = receipt.supervision ?? {};
    const elsewhere = delivery === "direct" && requestedScreen === "agent" && reason ? `\n${reason}` : "";
    context.output.writeText(`${receipt.action}: ok${detail ? ` (${detail})` : ""}${elsewhere}${next ? "\n" + next : ""}`);
  } else {
    throw new ScoutCliError([receipt.error ?? `browser ${subcommand} failed`, receipt.readiness && renderReadiness(receipt.readiness)].filter(Boolean).join("\n"));
  }
}
