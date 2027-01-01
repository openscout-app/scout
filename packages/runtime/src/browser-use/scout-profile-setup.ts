/**
 * Setup for driving the Scout profile in normal Google Chrome. Agent-runnable:
 * a dry run changes nothing, a real run is idempotent, and every step that is
 * not ready says what to do next. The operator does the two steps only a
 * person can do (loading the extension and choosing its profile); setup checks
 * them and opens a Scout profile window to do them in.
 */
import type { ScoutCompanionAdapter } from "./scout-companion.js";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { isDedicatedScoutDirectoryName, type ScoutNativeBrowserAdapter, type ScoutProfileSetupStep } from "./scout-native.js";

export type ScoutProfileSetupReport = {
  autoFixed?: string[];
  /** True when an agent can drive the profile now. */
  ok: boolean;
  dryRun: boolean;
  profileDirectory: string;
  steps: ScoutProfileSetupStep[];
  /** Diagnostic only. A live role is required even when we saw it before. */
  lastScoutHelloAt?: number;
  /** The first thing to do, when not ok. */
  next?: string;
  /** True when this run opened a Scout profile window for the operator. */
  openedWindow?: boolean;
};

export function companionBuilt(folder: string) {
  try {
    return ["manifest.json", "service-worker.js", "setup.html", "setup-page.js", "bridge.html", "bridge-page.js"]
    .every(file => statSync(resolve(folder, file), { throwIfNoEntry: false })?.isFile());
  } catch { return false; }
}

export function scoutCompanionInstallSteps(extensionDir?: string): string {
  return "Confirm the dedicated Scout profile and allowed origins, then approve Companion in Chrome"
    + (extensionDir ? ` using the prepared unpacked extension at ${extensionDir}.` : ".");
}

export async function setupScoutChromeProfile(args: {
  native: ScoutNativeBrowserAdapter;
  companion: ScoutCompanionAdapter;
  dryRun?: boolean;
  profile?: string;
  extensionDir?: string;
  extensionError?: string;
  /** An open may wait for the worker. Only a foreground open may wake an existing profile. */
  resume?: "wait" | "wake";
  /** Explicit setup after removal. Never used for automatic recovery. */
  repair?: boolean;
  background?: boolean;
  /** Personal setup only prepares the bridge and bundle, never profile state. */
  personal?: boolean;
  startBridge?: () => Promise<void>;
  bridgeUrl?: string;
  prepareExtension?: (dryRun: boolean) => Promise<{ folder?: string; store?: string; fixed?: string }>;
  guide?: (message: string) => void;
  timeoutMs?: number;
}): Promise<ScoutProfileSetupReport> {
  const dryRun = args.dryRun === true;
  let bridge = await args.companion.bridgeState();
  const autoFixed: string[] = [];
  let bridgeError = "";
  if (!dryRun && !bridge.running && args.startBridge) {
    try {
      await args.startBridge();
      for (let i = 0; i < 5 && !bridge.running; i++) {
        if (i) await new Promise(resolve => setTimeout(resolve, 250));
        bridge = await args.companion.bridgeState();
      }
      if (bridge.running) autoFixed.push("Started Companion bridge.");
    } catch (error) { bridgeError = String(error); }
  }
  const unassigned = () => bridge.unassigned.includes("chrome");
  const personal = args.background && args.personal;
  const paired = () => bridge.connections.includes(personal ? "chrome-personal" : "chrome-scout");
  // A role is sufficient for companion control, never proof of a specific folder.
  const repair = args.repair && !args.background;
  // A failed retry must not erase the evidence that put this request on the reconnect path.
  const initialHello = bridge.lastScoutHelloAt;
  const seen = !repair && !personal && !args.bridgeUrl && !!initialHello;
  const prepared = await args.native.prepareScoutProfile({
    dryRun: dryRun || args.background || paired() || seen, profile: args.profile,
  });
  const steps = personal ? prepared.steps.filter(s => s.id !== "profile") : prepared.steps;
  const access = steps.find(s => s.id === "access");
  const profile = steps.find(s => s.id === "profile");
  const defaultRole = (args.profile?.trim() || prepared.profileDirectory).toLowerCase() === "scout"
    || (!args.profile && profile?.status === "ok" && !isDedicatedScoutDirectoryName(prepared.profileDirectory));
  let openedWindow = false;
  const finish = (): ScoutProfileSetupReport => {
    if (!personal && paired() && defaultRole && profile?.status !== "failed") {
      if (access) access.status = "optional";
      if (!profile || profile.status === "would_create") {
        // Keep the profile step in its usual place: replace it, or follow the access step.
        const at = profile ? steps.indexOf(profile) : access ? steps.indexOf(access) + 1 : steps.length;
        steps.splice(at, profile ? 1 : 0, { id: "profile", status: "ok", detail: "Scout profile identified by Companion role (folder unknown)." });
      }
    }
    if (profile?.status === "created") autoFixed.push(profile.detail);
    const lastScoutHelloAt = bridge.lastScoutHelloAt ?? initialHello;
    const blocking = steps.find(s => s.id !== "access" && ["failed", "missing", "not_set_up", "disconnected"].includes(s.status))
      ?? steps.find(s => s.status === "failed");
    return {
      ok: !blocking, dryRun, autoFixed, steps: steps.map(({ next, ...step }) => step), profileDirectory: personal ? "Personal (folder unverified)" : prepared.profileDirectory,
      ...(defaultRole && !personal && lastScoutHelloAt ? { lastScoutHelloAt } : {}),
      ...(blocking?.next ? { next: blocking.next } : {}),
      ...(openedWindow ? { openedWindow } : {}),
    };
  };
  if (profile?.status === "failed") return finish();
  // Startup can win the race with the worker's 2s reconnect. Wait one retry plus
  // two bridge probes before dispatch. Never repeat the user's command.
  const waitForRole = async () => {
    const deadline = Date.now() + 2500;
    while (!paired() && bridge.running && !unassigned() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(250, deadline - Date.now())));
      bridge = await args.companion.bridgeState();
    }
  };
  const resume = !dryRun && defaultRole && !personal && !paired() && !unassigned() && bridge.running
    && (!args.background || args.resume);
  if (resume && (seen || autoFixed.length)) {
    await waitForRole();
    if ((!args.background || args.resume === "wake") && seen && !paired() && !unassigned() && bridge.running && profile?.status === "ok" && !access
        && !steps.some(step => step.id === "chrome" && step.status === "missing")) {
      try {
        await args.native.openScoutProfileWindow(prepared.profileDirectory, "resume");
        openedWindow = true;
        await waitForRole();
      } catch (error) { args.guide?.("Could not reopen the Scout profile. " + String(error)); }
    }
    if (paired()) autoFixed.push("Reconnected to the Scout Chrome profile.");
  }
  const endpoint = args.bridgeUrl ?? "http://127.0.0.1:4321";
  steps.push(bridge.running
    ? { id: "bridge", status: "ok", detail: `Bridge answering at ${endpoint}.` }
    : { id: "bridge", status: "missing", detail: `No healthy Companion bridge at ${endpoint}. ${bridgeError}`.trim(),
        next: args.bridgeUrl ? "Check the configured Companion bridge." : "Start Scout Computer to restore the local bridge." });
  // A missing socket does not establish that the extension is uninstalled. When
  // inventory is unavailable never guess the folder from an earlier role.
  if (!personal && defaultRole && !paired() && !unassigned() && (seen || (!repair && !!access && (dryRun || args.background)) || !bridge.running)) {
    steps.push({ id: "extension", status: "disconnected",
      detail: seen ? "Previously connected to the Scout profile. Waiting for Chrome."
        : "No live Scout connection. Installation status is unknown.",
      next: "Open the existing Scout profile in Chrome and check that Scout Browser Companion is enabled. Its saved role reconnects automatically."
        + " If you removed the profile or extension, run `scout browser setup --repair`." });
    return finish();
  }

  let folder = args.extensionDir && resolve(args.extensionDir);
  let store: string | undefined;
  let extensionError = args.extensionError;
  if (!paired() && !unassigned() && args.prepareExtension) {
    try {
      const result = await args.prepareExtension(dryRun);
      folder = result.folder;
      store = result.store;
      if (result.fixed) autoFixed.push(result.fixed);
    } catch (error) { extensionError = String(error); }
  }
  const built = folder && companionBuilt(folder) ? folder : undefined;
  if (built || store) steps.push({ id: "files", status: "ok", detail: built ?? store! });
  else if (!paired() && !unassigned()) {
    steps.push({ id: "files", status: "missing", detail: extensionError ?? "Companion files not staged yet.",
      next: extensionError ? "Check Companion source availability or configuration." : "Allow Scout to prepare Companion on first use." });
  }

  const approval = () => unassigned()
    ? 'Confirm allowed origins and choose "This is Scout\'s profile" in Companion only in the dedicated profile.'
    : store ? "Confirm the Scout profile and allowed origins, then enable Companion when Chrome prompts."
    : scoutCompanionInstallSteps(built);
  let waited = false;
  if (!dryRun && !args.background && !paired() && bridge.running && defaultRole && (built || store || unassigned())
      && !steps.some(s => s.id === "chrome" && s.status === "missing")) {
    if (!access) {
      try {
        await args.native.openScoutProfileWindow(prepared.profileDirectory);
        openedWindow = true;
      } catch (error) {
        args.guide?.(`Could not open Chrome: ${String(error)}`);
      }
    }
    args.guide?.(approval());
    const deadline = Date.now() + (args.timeoutMs ?? 0);
    if (args.timeoutMs) args.guide?.("Waiting for Chrome to connect…");
    while (!paired() && Date.now() < deadline) {
      waited = true;
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, deadline - Date.now())));
      bridge = await args.companion.bridgeState();
    }
  }
  if (!bridge.running && steps.some(s => s.id === "bridge" && s.status === "ok")) {
    const step = steps.find(s => s.id === "bridge")!;
    Object.assign(step, { status: "missing", detail: "Bridge not answering.", next: "Start Scout Computer and retry setup." });
  }
  if (personal) {
    steps.push(paired()
      ? { id: "extension", status: "ok", detail: "Personal Chrome Companion paired; explicit permission required." }
      : { id: "extension", status: "missing", detail: "No personal Chrome Companion connected.",
          next: "Confirm the personal profile and permitted origins before authorizing Companion there." });
  } else if (paired() && !defaultRole) {
    steps.push({ id: "extension", status: "failed", detail: "The paired Scout role cannot verify a different Chrome profile folder.",
      next: "Confirm the paired Scout role without specifying a folder." });
  } else if (paired()) {
    steps.push({ id: "extension", status: "ok", detail: "Scout Browser Companion connected." });
  } else {
    steps.push({ id: "extension", status: unassigned() ? "not_set_up" : "missing",
      detail: (waited && bridge.running ? "Timed out. " : "") + (unassigned() ? "Chrome extension connected without a role." : "No Chrome Companion connected for Scout."),
      next: approval() });
  }
  return finish();
}
