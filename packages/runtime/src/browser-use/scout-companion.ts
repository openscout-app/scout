/**
 * Scout Browser Companion adapter: drives a normal Chrome profile through the
 * Scout Browser Companion extension installed in that profile, over the local
 * companion bridge (Scout Computer serves it on 127.0.0.1:4321).
 *
 * The extension is installed per profile and announces the role the operator
 * gave that profile on its setup page: "scout" for the dedicated Scout profile,
 * "personal" for one of the operator's own profiles. The bridge keys each
 * connection by `<browser>-<role>` (for example `chrome-scout`), and every
 * command names the role it is meant for, so the extension refuses a command
 * for another profile even if the bridge hands it the wrong connection.
 * Personal profiles act only with `allowPersonalProfile: true`.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  validateBrowserTabId,
  type BrowserActionRequest,
  type BrowserAdapterHealth,
  type BrowserLease,
  type BrowserProfileInfo,
  type BrowserReceipt,
  type BrowserSurfaceMode,
} from "@openscout/protocol";
import type { BrowserAdapter } from "./adapter.js";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:4321";

export function resolveCompanionBridgeUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SCOUT_BROWSER_COMPANION_URL ?? DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
}

export type CompanionProfileRole = "scout" | "personal";

/** Bridge keys, in preference order, for each profile role. */
const BRIDGE_KEYS: Record<CompanionProfileRole, readonly string[]> = {
  scout: ["chrome-scout", "safari-scout"],
  personal: ["chrome-personal", "safari-personal"],
};
/** Keys an older or not-yet-set-up extension announces: connected, but bound to no profile. */
const UNASSIGNED_KEYS = new Set(["chrome", "safari", "unknown"]);

export type CompanionAdapterOptions = {
  bridgeUrl?: string;
  fetchImpl?: typeof fetch;
  /** Request timeout for one command; the bridge itself gives up after 30s. */
  commandTimeoutMs?: number;
  /** Deadline for one bridge health read. */
  healthTimeoutMs?: number;
};

export type CompanionBridgeState = {
  /** Bridge reachable at all. */
  running: boolean;
  /** Milliseconds since epoch, for recovery guidance only. Never evidence of a live role. */
  lastScoutHelloAt?: number;
  /** Every connection key the bridge reports. */
  connections: string[];
  /** Roles with a connected, set-up extension. */
  roles: CompanionProfileRole[];
  /** Connections from an extension not yet set up for a profile. */
  unassigned: string[];
};

export type ScoutCompanionAdapter = BrowserAdapter & {
  bridgeState(): Promise<CompanionBridgeState>;
};

export const COMPANION_NOT_SET_UP_MESSAGE =
  "The Scout Browser Companion extension is connected but not set up for a profile yet: "
  + "in the Scout profile, open its setup page (chrome://extensions > Scout Browser Companion > Extension options) "
  + "and choose \"This is Scout's profile\".";

export const NAMED_SCOUT_PROFILE_MESSAGE =
  "The extension cannot verify a named Chrome folder. Omit profile to use the paired Scout profile.";

const NOT_RUNNING = "Scout Browser Companion bridge is not responding.";

export function readCompanionBridgeState(payload: unknown): CompanionBridgeState {
  const { browsers: raw, lastScoutHelloAt } = (payload ?? {}) as { browsers?: unknown; lastScoutHelloAt?: unknown };
  const browsers = Array.isArray(raw) ? raw.filter((b): b is string => typeof b === "string") : [];
  const roles = (Object.keys(BRIDGE_KEYS) as CompanionProfileRole[])
    .filter((role) => BRIDGE_KEYS[role].some((key) => browsers.includes(key)));
  return {
    running: true,
    connections: browsers,
    ...(typeof lastScoutHelloAt === "number" && lastScoutHelloAt > 0 && Number.isFinite(lastScoutHelloAt)
      ? { lastScoutHelloAt } : {}),
    roles,
    unassigned: browsers.filter((b) => UNASSIGNED_KEYS.has(b)),
  };
}

function isScoutProfileName(profile: string | undefined): boolean {
  if (profile === undefined) return true;
  const trimmed = profile.trim().toLowerCase();
  return trimmed === "scout" || trimmed.startsWith("scout-");
}

/** Which profile role a request is for. Personal needs the explicit grant. */
function roleForRequest(request: BrowserActionRequest): CompanionProfileRole {
  if (request.profileScope === "personal") return "personal";
  if (request.profileScope === "scout-scoped") return "scout";
  return isScoutProfileName(request.profile) ? "scout" : "personal";
}

export function createScoutCompanionAdapter(options: CompanionAdapterOptions = {}): ScoutCompanionAdapter {
  const bridgeUrl = options.bridgeUrl?.replace(/\/+$/, "") ?? resolveCompanionBridgeUrl();
  const fetchImpl = options.fetchImpl ?? fetch;
  const commandTimeoutMs = options.commandTimeoutMs ?? 35_000;
  const healthTimeoutMs = options.healthTimeoutMs ?? 1_500;

  async function bridgeState(): Promise<CompanionBridgeState> {
    try {
      const response = await fetchImpl(`${bridgeUrl}/health`, { signal: AbortSignal.timeout(healthTimeoutMs) });
      const payload = response.ok ? await response.json() : null;
      if (!Array.isArray(payload?.browsers) || payload.ok === false) {
        return { running: false, connections: [], roles: [], unassigned: [] };
      }
      return readCompanionBridgeState(payload);
    } catch {
      return { running: false, connections: [], roles: [], unassigned: [] };
    }
  }

  const fail = (
    request: BrowserActionRequest,
    lease: BrowserLease | undefined,
    at: number,
    error: string,
    data?: Record<string, unknown>,
    mode: BrowserSurfaceMode = request.mode ?? "companion",
  ): BrowserReceipt => ({
    ok: false,
    action: request.action,
    adapter: "scout-companion",
    mode,
    leaseId: lease?.leaseId,
    url: request.url,
    controlAvailable: false,
    error,
    ...(data ? { data } : {}),
    at,
  });

  async function health(): Promise<BrowserAdapterHealth> {
    const state = await bridgeState();
    if (!state.running) {
      return { id: "scout-companion", available: false, mode: "companion", bridgeUrl, reason: NOT_RUNNING };
    }
    if (state.roles.length > 0) {
      const chromeRoles = state.roles.filter((role) => state.connections.includes(`chrome-${role}`));
      const profiles: BrowserProfileInfo[] = chromeRoles.map((role) => ({
        name: role === "scout" ? "Scout" : "Personal (companion)",
        source: "chrome",
        mode: "regular",
        profileScope: role === "scout" ? "scout-scoped" : "personal",
      }));
      return {
        id: "scout-companion",
        available: true,
        mode: chromeRoles.includes("scout") ? "regular" : "companion",
        bridgeUrl,
        profiles,
      };
    }
    return {
      id: "scout-companion",
      available: false,
      mode: "companion",
      bridgeUrl,
      reason: state.unassigned.length > 0
        ? COMPANION_NOT_SET_UP_MESSAGE
        : "Bridge is running, waiting for the Scout Browser Companion extension.",
    };
  }

  return {
    id: "scout-companion",
    bridgeState,
    health,

    async execute(request: BrowserActionRequest, lease?: BrowserLease): Promise<BrowserReceipt> {
      const at = Date.now();
      if (request.tabId !== undefined) {
        const validatedTabId = validateBrowserTabId(request.tabId);
        if (!validatedTabId.ok) return fail(request, lease, at, validatedTabId.error, { code: "invalid_tab_id" });
      }
      if (request.action === "companion_status") {
        const status = await health();
        return {
          ok: status.available,
          action: request.action,
          adapter: "scout-companion",
          mode: status.mode,
          leaseId: lease?.leaseId,
          controlAvailable: status.available,
          data: status,
          error: status.reason,
          at,
        };
      }

      if (request.action === "close" && request.scope === "browser") {
        return fail(
          request,
          lease,
          at,
          "Refusing to close the user's regular browser through Scout Browser Companion; close individual tabs or quit the browser directly.",
          { code: "regular_browser_close_refused" },
        );
      }

      const role = roleForRequest(request);
      if (role === "scout" && request.profile) {
        return fail(request, lease, at,
          NAMED_SCOUT_PROFILE_MESSAGE,
          { code: "companion_profile_mismatch", profileRole: role });
      }
      if (role === "personal" && request.allowPersonalProfile !== true && lease?.personalProfilePermitted !== true) {
        return fail(
          request,
          lease,
          at,
          "Driving one of the operator's own Chrome profiles needs explicit permission (allowPersonalProfile: true).",
          { code: "personal_profile_permission_required", profileRole: role },
        );
      }

      const state = await bridgeState();
      const mode: BrowserSurfaceMode = request.mode ?? (role === "scout" ? "regular" : "companion");
      const candidates = mode === "regular" ? [`chrome-${role}`] : BRIDGE_KEYS[role];
      const key = candidates.find((k) => state.connections.includes(k));
      if (!key) {
        const reason = !state.running
          ? NOT_RUNNING
          : state.unassigned.length > 0
            ? COMPANION_NOT_SET_UP_MESSAGE
            : role === "scout"
              ? "The Scout Browser Companion extension is not connected in the Scout profile. Run `scout browser setup --dry-run` for the next step."
              : "No Chrome profile of yours has the Scout Browser Companion extension set up as a personal profile.";
        return fail(request, lease, at, reason, { code: "companion_not_connected", next: reason, profileRole: role });
      }

      const postCommand = async (body: Record<string, unknown>): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> => {
        const response = await fetchImpl(`${bridgeUrl}/command`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(commandTimeoutMs),
        });
        const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        return { ok: response.ok && data.ok !== false, status: response.status, data };
      };
      try {
        const sent = await postCommand({
          browser: key,
          profileRole: role,
          allowPersonalProfile: role === "personal" ? true : undefined,
          action: request.action,
          url: request.url,
          selector: request.selector,
          label: request.label,
          text: request.text,
          tabId: request.tabId,
          viewport: request.viewport,
          reset: request.reset,
          newTab: request.newTab,
          background: request.background,
            scope: request.scope,
        });
        const data = sent.data;
        if (!sent.ok) {
          return fail(
            request,
            lease,
            at,
            typeof data.error === "string" ? data.error : `Companion command failed (${sent.status}).`,
            { ...(typeof data.code === "string" ? { code: data.code } : {}), profileRole: role },
            mode,
          );
        }
        if (data.profileRole !== role) {
          return fail(
            request,
            lease,
            at,
            `Refusing a reply that does not come from the extension in the ${role} profile (it named '${String(data.profileRole ?? "none")}').`,
            { code: "companion_profile_mismatch", profileRole: role },
            mode,
          );
        }

        const { screenshot, ok: _ok, ...rest } = data as {
          screenshot?: { data?: unknown; captureId?: unknown; chunks?: unknown };
        } & Record<string, unknown>;
        let artifactPath: string | undefined;
        if (request.action === "screenshot") {
          let base64 = typeof screenshot?.data === "string" ? screenshot.data : "";
          if (!base64 && typeof screenshot?.captureId === "string" && typeof screenshot.chunks === "number") {
            // Large captures come in pieces: Chrome splits big WebSocket messages into
            // continuation frames, which the bridge may not reassemble.
            const pieces: string[] = [];
            for (let index = 0; index < Math.min(screenshot.chunks, 500); index++) {
              const piece = await postCommand({
                browser: key,
                profileRole: role,
                allowPersonalProfile: role === "personal" ? true : undefined,
                action: "screenshot_chunk",
                captureId: screenshot.captureId,
                index,
              });
              const chunk = (piece.data as { chunk?: { index?: unknown; data?: unknown } }).chunk;
              if (!piece.ok || piece.data.profileRole !== role || chunk?.index !== index || typeof chunk.data !== "string") {
                const reason = typeof piece.data.error === "string" ? piece.data.error : "the extension returned no piece";
                return fail(request, lease, at, `Screenshot piece ${index + 1} of ${screenshot.chunks} failed: ${reason}.`, { profileRole: role }, mode);
              }
              pieces.push(chunk.data);
            }
            base64 = pieces.join("");
          }
          if (!base64) {
            return fail(request, lease, at, "The extension returned no screenshot.", { profileRole: role }, mode);
          }
          const bytes = Buffer.from(base64, "base64");
          artifactPath = request.outputPath?.trim() || join(tmpdir(), `scout-browser-${at}.png`);
          await mkdir(dirname(artifactPath), { recursive: true });
          await writeFile(artifactPath, bytes);
          rest.bytes = bytes.length;
        }

        return {
          ok: true,
          action: request.action,
          adapter: "scout-companion",
          mode,
          leaseId: lease?.leaseId,
          url: typeof data.url === "string" ? data.url : request.url,
          title: typeof data.title === "string" ? data.title : undefined,
          controlAvailable: true,
          snapshot: data.snapshot,
          artifactPath,
          data: {
            ...rest,
            profileScope: role === "scout" ? "scout-scoped" : "personal",
            ...(role === "scout" ? { profile: "Scout" } : request.profile ? { profile: request.profile } : {}),
          },
          at,
        };
      } catch (error) {
        return fail(
          request,
          lease,
          at,
          error instanceof Error ? error.message : "Could not reach the Scout Browser Companion bridge.",
          { profileRole: role },
          mode,
        );
      }
    },
  };
}
