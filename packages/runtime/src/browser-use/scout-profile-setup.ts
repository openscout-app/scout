/**
 * Setup for driving the Scout profile in normal Google Chrome. Agent-runnable:
 * a dry run changes nothing, a real run is idempotent, and every step that is
 * not ready says what to do next. The operator does the two steps only a
 * person can do (loading the extension and choosing its profile); setup checks
 * them and opens a Scout profile window to do them in.
 */
import { COMPANION_NOT_SET_UP_MESSAGE, type ScoutCompanionAdapter } from "./scout-companion.js";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { isDedicatedScoutDirectoryName, type ScoutNativeBrowserAdapter, type ScoutProfileSetupStep } from "./scout-native.js";

export type ScoutProfileSetupReport = {
  /** True when an agent can drive the profile now. */
  ok: boolean;
  dryRun: boolean;
  profileDirectory: string;
  steps: ScoutProfileSetupStep[];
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
  if (!extensionDir || !companionBuilt(extensionDir)) return "Run `scout browser setup` to prepare the extension.";
  return `In the Scout profile window, open chrome://extensions → Developer mode → Load unpacked → ${extensionDir}. `
    + `On the setup page choose "This is Scout's profile".`;
}

export async function setupScoutChromeProfile(args: {
  native: ScoutNativeBrowserAdapter;
  companion: ScoutCompanionAdapter;
  dryRun?: boolean;
  profile?: string;
  extensionDir?: string;
  extensionError?: string;
  guide?: (message: string) => void;
  timeoutMs?: number;
}): Promise<ScoutProfileSetupReport> {
  const dryRun = args.dryRun === true;
  let bridge = await args.companion.bridgeState();
  const paired = () => bridge.connections.includes("chrome-scout");
  // A role is sufficient for companion control, never proof of a specific folder.
  const prepared = await args.native.prepareScoutProfile({ dryRun: dryRun || paired(), profile: args.profile });
  const steps = prepared.steps;
  const access = steps.find(s => s.id === "access");
  const profile = steps.find(s => s.id === "profile");
  const defaultRole = (args.profile?.trim() || prepared.profileDirectory).toLowerCase() === "scout"
    || (!args.profile && profile?.status === "ok" && !isDedicatedScoutDirectoryName(prepared.profileDirectory));
  let openedWindow = false;
  const finish = (): ScoutProfileSetupReport => {
    if (paired() && defaultRole && profile?.status !== "failed") {
      if (access) access.status = "optional";
      if (!profile || profile.status === "would_create") {
        // Keep the profile step in its usual place: replace it, or follow the access step.
        const at = profile ? steps.indexOf(profile) : access ? steps.indexOf(access) + 1 : steps.length;
        steps.splice(at, profile ? 1 : 0, { id: "profile", status: "ok", detail: "Scout profile identified by Companion role (folder unknown)." });
      }
    }
    const blocking = steps.find(s => ["failed", "missing", "not_set_up"].includes(s.status));
    return {
      ok: !blocking, dryRun, steps, profileDirectory: prepared.profileDirectory,
      ...(blocking?.next ? { next: blocking.next } : {}),
      ...(openedWindow ? { openedWindow } : {}),
    };
  };
  if (profile?.status === "failed") return finish();
  steps.push(bridge.running
    ? { id: "bridge", status: "ok", detail: "Bridge answering." }
    : { id: "bridge", status: "missing", detail: "Bridge not answering.", next: "Start Scout Computer, then run `scout browser setup`." });
  const folder = args.extensionDir && resolve(args.extensionDir);
  const built = folder && companionBuilt(folder) ? folder : undefined;
  if (built) steps.push({ id: "files", status: "ok", detail: built });
  else if (!paired() && !bridge.unassigned.length) {
    steps.push({ id: "files", status: "missing", detail: args.extensionError ?? "Companion files not ready.",
      next: dryRun ? "Run `scout browser setup` to prepare the extension."
        : "Set SCOUT_BROWSER_COMPANION_DIR to the current packages/browser-companion folder (with setup.html and src/setup-page.ts) or its built dist directory and retry setup." });
  }

  let waited = false;
  if (!dryRun && !paired() && bridge.running && defaultRole && (built || bridge.unassigned.length)
      && !steps.some(s => s.id === "chrome" && s.status === "missing")) {
    if (!access) {
      try {
        await args.native.openScoutProfileWindow(prepared.profileDirectory);
        openedWindow = true;
      } catch (error) {
        args.guide?.(`Could not open Chrome: ${String(error)}`);
      }
    }
    if (access) args.guide?.(access.next!);
    args.guide?.(openedWindow ? "Opened the Scout profile window." :
      "In Chrome, switch to Scout or use Profiles → Add to create a separate profile named Scout.");
    args.guide?.(bridge.unassigned.length ? COMPANION_NOT_SET_UP_MESSAGE : scoutCompanionInstallSteps(built));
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
  const login = "Sign in to sites such as Google in this profile before asking Scout to use them.";
  if (paired() && !defaultRole) {
    steps.push({ id: "extension", status: "failed", detail: "The paired Scout role cannot verify a different Chrome profile folder.",
      next: "Run `scout browser setup` without --profile." });
  } else if (paired()) {
    steps.push({ id: "extension", status: "ok", detail: "Scout Browser Companion connected. " + login });
  } else {
    steps.push({ id: "extension", status: bridge.unassigned.length ? "not_set_up" : "missing",
      detail: (waited && bridge.running ? "Timed out. " : "") + "No paired Chrome extension.",
      next: bridge.unassigned.length ? COMPANION_NOT_SET_UP_MESSAGE : scoutCompanionInstallSteps(built) });
  }
  return finish();
}
