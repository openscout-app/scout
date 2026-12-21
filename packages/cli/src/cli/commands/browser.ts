import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
  companionBuilt,
  createDefaultBrowserRouter,
  createScoutCompanionAdapter,
  createScoutNativeBrowserAdapter,
  setupScoutChromeProfile,
  type BrowserRouter,
  type ScoutProfileSetupReport,
} from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const BROWSER_HELP = `scout browser — Scout Computer's real non-headless browser surface (normal Chrome, companion, Safari, browser-use)

Usage:
  scout browser status [--json]
  scout browser profiles [--json]
  scout browser setup [--dry-run] [--profile <dir>] [--json]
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
  In that window: chrome://extensions > Developer mode > Load unpacked > the printed folder, then choose
  "This is Scout's profile" on the page it opens. Sign in to sites such as Google in this profile.
  Until then, open still works in the Scout profile; snapshot, click and the rest say what is missing.

Profiles:
  \`scout browser profiles\` lists normal Chrome profiles (scout-scoped vs personal) alongside any isolated managed Chrome profiles.

Screen / direct mode:
  Managed Chrome defaults to Scout Computer's off-screen Virtual Agent Space (\`--screen agent\`) when connected, and degrades to direct CDP when Scout Computer is offline.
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
  return { positional, adapter, mode, screen, pip, profile, profileScope, allowPersonalProfile, url, tabId, label, outputPath, width, height, mobile, reset, background, newTab, scope, allowOrigins, dryRun, help };
}

export type ScoutProfileSetupRunner = (options: { dryRun: boolean; profile?: string; guide?: (message: string) => void }) => Promise<ScoutProfileSetupReport>;

const STEP_LABELS: Record<string, string> = {
  chrome: "Google Chrome",
  profile: "Scout profile",
  bridge: "Companion bridge",
  extension: "Extension",
  files: "Extension files",
  access: "Chrome data",
};

function renderSetupReport(report: ScoutProfileSetupReport): string {
  const state = report.ok
    ? (report.dryRun ? "has nothing blocking it" : "is ready to drive")
    : "is not set up yet";
  const lines = [
    `${report.dryRun ? "Dry run: " : ""}Chrome profile '${report.profileDirectory}' ${state}`,
    ...report.steps.map((step) => `  ${(STEP_LABELS[step.id] ?? step.id).padEnd(18)} ${step.status.padEnd(13)} ${step.detail}${step.next ? " Next: " + step.next : ""}`),
  ];
  return lines.join("\n");
}

const companionRevision = "f99d58cc6dddc89877e0709e050dc27f87a2f9bb";
const entries = ["service-worker", "setup-page", "bridge-page"];
const assets = ["setup.html", "bridge.html", "manifest.json"];
const inputs = [...assets, ...entries.map(name => `src/${name}.ts`), "src/messages.ts", "src/page-actions.ts"];

// Fetch only the pinned extension inputs. Never run scripts from the apps checkout.
async function fetchCompanion(repository: string, source: string) {
  await mkdir(join(source, "src"));
  for (const file of inputs) {
    const path = `repos/${repository}/contents/packages/browser-companion/${file}?ref=${companionRevision}`;
    const child = Bun.spawn(["gh", "api", "--hostname", "github.com", path, "-H", "Accept: application/vnd.github.raw+json"], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15000,
    });
    const [code, data, error] = await Promise.all([child.exited, new Response(child.stdout).bytes(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`${file}: ${error.trim() || "gh api failed"}`);
    await writeFile(join(source, file), data);
  }
}

function buildDiagnostic(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length) return error.errors.map(buildDiagnostic).join("\n");
  return String(error);
}

// Resolve relative to this CLI checkout, never the caller's working directory.
export async function companionFolder(dryRun: boolean, guide?: (text: string) => void, {
  override = process.env.SCOUT_BROWSER_COMPANION_DIR?.trim(),
  output = join(homedir(), ".openscout", "browser-companion"),
  cli = dirname(fileURLToPath(import.meta.url)),
  download = fetchCompanion,
} = {}) {
  const packaged = join(cli, "browser-companion");
  if (!override && companionBuilt(packaged)) return packaged;
  if (!override && companionBuilt(output)) return output;
  let root = cli;
  while (dirname(root) !== root && !existsSync(join(root, ".git"))) root = dirname(root);
  const { NATIVE_CANDIDATE_SOURCE_REPOSITORIES } = await import("./install.ts");
  const repository = NATIVE_CANDIDATE_SOURCE_REPOSITORIES[0]!;
  const sibling = resolve(root, "..", repository.split("/").at(-1)!, "packages/browser-companion");
  let source = override ? resolve(override) : dirname(root) !== root && existsSync(sibling) ? sibling : "";
  if (source && companionBuilt(source)) return source;
  if (source && companionBuilt(join(source, "dist"))) return join(source, "dist");
  if (dryRun) return;
  if (typeof Bun === "undefined") throw new Error("Run Scout with Bun to build the Companion extension.");
  let temporary: string | undefined;
  try {
    if (!source) {
      guide?.("Fetching pinned Companion sources with gh…");
      temporary = source = await mkdtemp(join(tmpdir(), "scout-companion-"));
      try {
        await download(repository, source);
      } catch (error) {
        throw new Error(`Companion download failed: ${String(error)}. Install gh and sign in with read access to ${repository}.`);
      }
    }
    const missing = inputs.filter(file => !existsSync(join(source, file)));
    if (missing.length) throw new Error(`Incompatible Companion at ${source}: missing ${missing.join(", ")}.`);
    await mkdir(output, { recursive: true });
    try {
      const result = await Bun.build({
        entrypoints: entries.map(name => join(source, "src", name + ".ts")),
        outdir: output, target: "browser", format: "esm", naming: "[name].js", throw: false,
      });
      if (!result.success) throw new AggregateError(result.logs, "Bundle failed");
    } catch (error) {
      throw new Error("Companion build failed: " + buildDiagnostic(error));
    }
    for (const name of assets) await copyFile(join(source, name), join(output, name));
    if (!companionBuilt(output)) throw new Error("Companion build incomplete.");
    return output;
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

const defaultScoutProfileSetup: ScoutProfileSetupRunner = async (options) => {
  let extensionError: string | undefined;
  const extensionDir = await companionFolder(options.dryRun, options.guide).catch(error => {
    extensionError = error instanceof Error ? error.message : String(error);
    return undefined;
  });
  if (!options.dryRun && extensionDir && options.guide && process.platform === "darwin" && typeof Bun !== "undefined") {
    try {
      if (await Bun.spawn(["/usr/bin/pbcopy"], { stdin: new TextEncoder().encode(extensionDir) }).exited === 0) {
        options.guide("Copied extension folder: " + extensionDir);
      }
    } catch { /* The path is also printed. */ }
  }
  return setupScoutChromeProfile({
    ...options, native: createScoutNativeBrowserAdapter(), companion: createScoutCompanionAdapter(),
    extensionDir, extensionError, timeoutMs: options.guide ? 120_000 : 0,
  });
};

export async function runBrowserCommand(
  context: ScoutCommandContext,
  args: string[],
  router: BrowserRouter = createDefaultBrowserRouter(),
  setupScoutProfile: ScoutProfileSetupRunner = defaultScoutProfileSetup,
): Promise<void> {
  const subcommand = args[0];
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    context.output.writeText(BROWSER_HELP);
    return;
  }

  const parsed = parseFlags(args.slice(1));
  if (parsed.help) {
    context.output.writeText(BROWSER_HELP);
    return;
  }

  const driverId = context.env.SCOUT_AGENT_ID?.trim() || "scout-cli";

  if (subcommand === "status") {
    const adapters = await router.health();
    const lease = router.currentLease();
    const setup = await setupScoutProfile({ dryRun: true });
    const payload = { adapters, lease, setup };
    context.output.writeValue(payload, () =>
      renderSetupReport(setup) + "\n" + adapters.map((a) => {
        const state = a.available ? "ready" : "unavailable";
        const extra = [
          a.bridgeUrl,
          a.profiles?.length ? `profiles: ${a.profiles.map((p) => p.name).join(", ")}` : null,
          a.reason,
        ].filter(Boolean).join(" · ");
        return `${a.id.padEnd(16)} ${state.padEnd(12)} ${extra}`.trimEnd();
      }).join("\n"),
    );
    return;
  }

  if (subcommand === "setup") {
    const report = await setupScoutProfile({
      dryRun: parsed.dryRun, profile: parsed.profile,
      ...(!parsed.dryRun && context.output.mode !== "json" ? { guide: (message: string) => context.output.writeText(message) } : {}),
    });
    context.output.writeValue(report, () => renderSetupReport(report));
    if (!report.ok && !report.dryRun) process.exitCode = 1;
    return;
  }

  if (subcommand === "profiles") {
    const receipt = await router.execute({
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
      return [data?.next, listing].filter(Boolean).join("\n");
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

  const receipt = await router.execute(request);
  if (context.output.mode === "json") {
    context.output.writeValue(receipt, () => "");
    if (!receipt.ok) process.exitCode = 1;
  } else if (receipt.ok) {
    const detail = [receipt.adapter, receipt.url, receipt.title, receipt.artifactPath].filter(Boolean).join(" · ");
    const next = (receipt.data as { next?: string } | undefined)?.next;
    context.output.writeText(`${receipt.action}: ok${detail ? ` (${detail})` : ""}${next ? "\nNext: " + next : ""}`);
  } else {
    throw new ScoutCliError(receipt.error ?? `browser ${subcommand} failed`);
  }
}
