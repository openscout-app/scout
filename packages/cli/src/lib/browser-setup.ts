import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_CANDIDATE_SOURCE_REPOSITORIES } from "./native-source.ts";
import { scoutDesktopHelperPaths, scoutDesktopInstallCandidates } from "./host/app-identity.ts";
import {
  isOriginAllowed, isSecretCutoffOrigin, validateBrowserUrl,
  type BrowserActionRequest, type BrowserAdapterHealth, type BrowserLease, type BrowserReceipt,
} from "@openscout/protocol";
import {
  companionBuilt, createScoutCompanionAdapter, createScoutNativeBrowserAdapter, setupScoutChromeProfile,
  type ScoutProfileSetupReport,
} from "@openscout/runtime/browser-use";

const companionRevision = "3120a803481eadee7c64be533f1a40ba8ec65f49";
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

async function startComputer() {
  const helper = scoutDesktopInstallCandidates(homedir())
    .map(app => scoutDesktopHelperPaths(app).computer).find(path => existsSync(path));
  if (!helper) throw new Error("Scout Computer helper not installed.");
  const child = Bun.spawn(["/usr/bin/open", "-gj", helper], {
    stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 4000,
  });
  if (await child.exited !== 0) throw new Error("Scout Computer could not start.");
}

// Chrome's per-user preference can offer installation in multiple profiles.
// Only an explicit deployment setting opts in. Never replace an existing file.
export async function prepareStore(id: string, dryRun: boolean, home = homedir()) {
  if (!/^[a-p]{32}$/.test(id)) throw new Error("Invalid SCOUT_BROWSER_COMPANION_STORE_ID.");
  const dir = join(home, "Library/Application Support/Google/Chrome/External Extensions");
  const path = join(dir, id + ".json");
  const external_update_url = "https://clients2.google.com/service/update2/crx";
  const store = `Chrome Web Store installation requested: ${id}`;
  if (!dryRun) {
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(path, JSON.stringify({ external_update_url }), { flag: "wx" });
      return { store, fixed: "Registered Companion with Chrome External Extensions." };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (!existsSync(path)) throw new Error("Chrome Web Store installation not requested yet.");
  if ((await Bun.file(path).json()).external_update_url !== external_update_url) {
    throw new Error("Conflicting Chrome external extension preference.");
  }
  return { store };
}

export type ScoutProfileSetupRunner = (options: {
  dryRun: boolean; background?: boolean; personal?: boolean; repair?: boolean; resume?: "wait" | "wake"; profile?: string; guide?: (message: string) => void;
}) => Promise<ScoutProfileSetupReport>;

export const defaultScoutProfileSetup: ScoutProfileSetupRunner = async (options) => {
  const mac = process.platform === "darwin";
  const bridgeUrl = process.env.SCOUT_BROWSER_COMPANION_URL;
  const storeId = process.env.SCOUT_BROWSER_COMPANION_STORE_ID?.trim();
  return setupScoutChromeProfile({
    ...options, native: createScoutNativeBrowserAdapter(), companion: createScoutCompanionAdapter(),
    bridgeUrl, startBridge: mac && !bridgeUrl ? startComputer : undefined,
    timeoutMs: options.guide ? 120_000 : 0,
    async prepareExtension(dryRun) {
      if (mac && storeId) return prepareStore(storeId, dryRun);
      const existing = await companionFolder(true);
      if (existing || dryRun) return { folder: existing };
      const folder = await companionFolder(false, options.guide);
      return { folder, fixed: "Built and staged Companion." };
    },
  });
};

function readyAdaptersOf(adapters: BrowserAdapterHealth[]): BrowserAdapterHealth["id"][] {
  const ready: BrowserAdapterHealth["id"][] = [];
  for (const adapter of adapters) {
    if (!adapter.available) continue;
    if (adapter.id === "scout-companion") {
      if (adapter.profiles?.some((p) => p.profileScope === "scout-scoped")) {
        ready.push(adapter.id);
      }
      continue;
    }
    if (adapter.id === "scout-desktop" || adapter.id === "scout-safari" || adapter.id === "browser-use") {
      ready.push(adapter.id);
    }
  }
  return ready;
}

export function readiness(adapters: BrowserAdapterHealth[], setup: ScoutProfileSetupReport) {
  const working: string[] = [];
  const notWorking: string[] = [];
  const needsApproval: string[] = [];
  const optionalSetup: string[] = [];
  const readyAdapters = readyAdaptersOf(adapters);
  const recommendedAdapter = readyAdapters[0] ?? null;
  const ready = setup.ok || readyAdapters.length > 0;

  for (const step of setup.steps) {
    if (step.status === "optional") continue;
    const good = step.status === "ok" || step.status === "created";
    const label = step.id === "bridge" ? "Companion bridge" : step.id;
    (good ? working : notWorking).push(`${label}: ${step.detail}`);
    if (step.id === "extension" && ["not_set_up", "missing"].includes(step.status)) {
      const note = "Confirm profile identity, permitted origins and Chrome extension enablement.";
      if (readyAdapters.length > 0) optionalSetup.push(note);
      else needsApproval.push(note);
    }
  }
  for (const adapter of adapters) {
    if (adapter.id === "scout-companion") {
      for (const profile of adapter.profiles ?? []) {
        if (profile.profileScope === "personal") working.push("Personal Chrome Companion paired (permission required).");
      }
      continue;
    }
    const name = adapter.id === "scout-native" ? "scout-native (CDP)" : adapter.id;
    if (adapter.available) working.push(name);
    else notWorking.push(name + ": " + (adapter.reason?.split(". ")[0] ?? "unavailable"));
  }

  let next = setup.next;
  if (recommendedAdapter && !setup.ok && !setup.steps.some(s => s.status === "disconnected")) {
    const others = readyAdapters.slice(1);
    const othersNote = others.length ? ` (also available: ${others.join(", ")})` : "";
    next = `Ready now with adapter '${recommendedAdapter}'${othersNote}.${setup.next ? ` Optional for dedicated Chrome profile: ${setup.next}` : ""}`;
  }

  return {
    ready,
    recommendedAdapter,
    readyAdapters,
    working,
    notWorking,
    autoFixed: setup.autoFixed ?? [],
    needsApproval,
    optionalSetup,
    next,
  };
}

/** Keep adapter metadata but leave instructions to the single readiness decision. */
export function statusAdapters(adapters: BrowserAdapterHealth[]) {
  return adapters.map(adapter => {
    if (adapter.id === "scout-companion" && adapter.reason?.includes("chrome://extensions")) {
      return { ...adapter, reason: "Companion connected without a profile role." };
    }
    if (!adapter.reason) return adapter;
    return { ...adapter, reason: adapter.reason.split(". ")[0] };
  });
}

export type Readiness = ReturnType<typeof readiness>;
export type BrowserResult = BrowserReceipt & { readiness?: Readiness; next?: string };
type Router = {
  health(): Promise<BrowserAdapterHealth[]>;
  currentLease(): BrowserLease | null | Promise<BrowserLease | null>;
  execute(request: BrowserActionRequest): Promise<BrowserReceipt>;
};

export async function executeBrowser(router: Router, request: BrowserActionRequest,
  setup: ScoutProfileSetupRunner = defaultScoutProfileSetup): Promise<BrowserResult> {
  const profiles = request.action === "profiles";
  const lease = await router.currentLease();
  const adapter = request.adapter ?? lease?.adapter;
  const mode = request.mode ?? lease?.mode;
  const regular = (!adapter || ["scout-companion", "scout-native"].includes(adapter))
    && mode !== "managed" && mode !== "remote" && request.profileScope !== "managed"
    // The agent screen never uses normal Chrome, so there is nothing there to prepare.
    && request.screen !== "agent";
  const personal = request.profileScope === "personal" || (!!request.profile && !/^scout(-|$)/i.test(request.profile))
    || (!request.profile && !request.profileScope && lease?.profileScope === "personal");
  const url = request.url && validateBrowserUrl(request.url);
  const permitted = !url || (url.ok && isOriginAllowed(url.url, request.policy)
    && (request.action !== "snapshot" || !isSecretCutoffOrigin(url.url, request.policy)));
  const prepare = regular && permitted && (!lease || lease.driverId === request.driverId)
    && (!personal || request.allowPersonalProfile || lease?.personalProfilePermitted)
    && ["profiles", "open", "snapshot", "tabs"].includes(request.action);
  const regularChrome = mode === "regular" || (!mode && !adapter && process.platform === "darwin");
  const resume = request.action === "open" && url && url.ok && regularChrome && (!adapter || adapter === "scout-companion")
    && !personal && !lease && !request.profile && request.tabId === undefined;
  const initial = prepare ? await setup({
    dryRun: false, background: true, personal,
    ...(resume ? { resume: request.background ? "wait" : "wake" } : {}),
  }) : undefined;
  // A reconnect targets the saved role. Even if the socket drops between
  // setup and dispatch, do not let native fallback create a profile or open the URL.
  const result = await router.execute(resume && initial?.lastScoutHelloAt
    ? { ...request, adapter: "scout-companion", mode: "regular" } : request);
  if (!profiles && result.ok && result.controlAvailable && !initial?.autoFixed?.length) return result;
  const data = result.data as Record<string, unknown> | undefined;
  const report = initial ?? await setup({ dryRun: true, background: true, personal });
  const step = report.steps.find(step => step.id === "profile" && step.status === "would_create");
  if (data?.created && step) {
    step.status = "created";
    step.detail = "Created the dedicated Chrome profile.";
    (report.autoFixed ??= []).push(step.detail);
  }
  const summary = readiness(await router.health(), report);
  const setupProblem = data?.code === "companion_not_connected" || data?.code === "chrome_access_denied";
  if (!profiles && !setupProblem) {
    summary.needsApproval = [];
    const stopped = typeof data?.code === "string" && data.code.startsWith("agent_screen_");
    summary.next = stopped && typeof data?.next === "string" ? data.next : result.error;
    if (data?.code === "personal_profile_permission_required") {
      summary.next = "Confirm the personal profile and permitted origins before authorizing Companion there.";
      summary.needsApproval.push(summary.next);
    }
  }
  if (summary.needsApproval.length && url && url.ok) {
    const origin = new URL(url.url).origin;
    if (origin !== "null") summary.needsApproval.push("Requested origin: " + origin);
  }
  if (!result.ok && result.error && !setupProblem) summary.notWorking.unshift(result.error);
  return {
    ...result, readiness: summary, next: summary.next,
    ...(setupProblem ? {
      data: { ...data, next: summary.next, note: undefined },
      error: result.ok ? undefined : data?.code === "chrome_access_denied"
        ? "macOS TCC denied Chrome profile discovery." : "Companion not connected for the requested profile.",
    } : {}),
  };
}
