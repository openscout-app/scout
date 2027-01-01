import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  evaluateComputerPolicy,
  type ComputerPolicy,
  type ComputerPolicyCapability,
} from "@openscout/protocol";

import { json, readRequestBody, badRequest } from "./broker-http-helpers.js";
import type { MeshHostResolution } from "./broker-session-wake.js";
import { HeldComputerAgentConnection, type HeldAgentCall, type HeldAgentReply } from "./computer-use/agent-connection.js";
import {
  buildComputerSetupUrl,
  COMPUTER_RECORDING_CODECS,
  COMPUTER_RECORDING_FIDELITIES,
  COMPUTER_RECORDING_FPS,
  LEASE_LIMITS_SECONDS,
  normalizeDriveNoteLine,
  resolveComputerRecordingOptions,
  type ComputerMissingPermission,
  type ComputerRecordingCodec,
  type ComputerRecordingFps,
} from "./computer-use/index.js";
import { describeComputerLeaseEnding, readComputerLease, type ComputerLeaseEnding } from "./computer-use/lease-state.js";
import { ARRANGE_WINDOWS_MAX, WINDOW_SLOTS } from "./computer-use/window-layout.js";
import { createScoutComputerLauncher, openScoutComputerSetupUrl, type ScoutComputerLauncher } from "./computer-use/launcher.js";
import { isMeshPeerTrustError, PeerTimeoutError } from "./mesh-peer-client.js";
import type { OperatorHubStore } from "./operator-hub.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";

// Computer use through the runtime: /v1/host-agent/computer/...
//
// A local client asks the runtime; the runtime asks the Scout Computer agent
// on its one held connection; the agent checks the lease. The runtime is the
// only holder of each lease's secret.
//
// What the runtime knows about a local caller: the transport (its own socket or
// loopback) and that the request carried no guest, scoped or peer credential.
// A local request carries no session or agent identity the runtime can verify,
// so the runtime CANNOT tell who a local caller is.
//
// A lease id is not enough to act. Lease ids can be guessed and drive status
// lists them, so if the id alone unlocked the held secret, any process of this
// user could ride a lease the operator accepted for someone else. Drive begin
// therefore returns a `driveToken` once: 32 random bytes, kept here only as a
// SHA-256 hash beside the agent's secret. Every route that uses a lease needs
// the lease id AND that token, compared in constant time. Missing or wrong is
// a 403 with the same answer whether or not the lease exists, and the agent is
// not called. The token is never listed, never logged, never sent to the
// agent, and appears in no response but the begin that issued it.
//
// What that does and does not do: it separates callers that do not share
// memory. It does not stop a process that can read the first caller's memory,
// or the output of the CLI command that printed the token. And the runtime
// still cannot say who a caller is; it can only say that this caller holds
// what the beginner of the lease was given.
//
// The agent's lease secrets live in one Map in this process. They are never
// written to disk, never logged, and never put in a response. A lease's secret
// and token hash are dropped together: when the lease is released, when the
// agent says the lease is unknown, refused, ended or stopped, and all at once
// when the held connection closes (the agent cancels a connection's leases
// when it closes). After a runtime restart the Map is empty, the token matches
// nothing, and the caller begins again.
//
// Release needs the token too: otherwise any local process could end another
// caller's run. A lease whose token is lost still ends, by the agent's idle
// limit or the operator's stop.
//
// All leases begun here share the one held connection. The agent counts
// waiting consent prompts per connection, so its limit applies to every agent
// using this runtime together, not to each. And the runtime cannot release a
// lease when the session that began it goes away: it is not told.

export type HostAgentComputerError = { error: string; detail?: string };
export type HostAgentComputerAnswer = { status: number; body: Record<string, unknown> | HostAgentComputerError };

export type HostAgentComputerCaller = {
  agent?: string;
  local?: boolean;
  identityVerified?: boolean;
  trustedPeer?: boolean;
  policy?: ComputerPolicy;
};

export const BROWSER_LEASE_DEFAULTS = Object.freeze({
  /** Auto-release a browser supervision lease if no browser action touches it for 90 seconds. */
  idleMs: 90_000,
  /** Hard maximum lifetime for a browser supervision lease (10 minutes). */
  maxMs: 10 * 60_000,
  /** Default cap on simultaneous runtime-owned browser supervision leases on this host. */
  maxConcurrent: 4,
});

export type BrowserLeaseLifecycleConfig = {
  idleMs?: number;
  maxMs?: number;
  maxConcurrent?: number;
  now?: () => number;
};

export type HostAgentComputerDeps = {
  /** One call to the agent on the held connection. */
  call?: HeldAgentCall;
  /** Registers a listener that runs each time the held connection closes. */
  onAgentClose?: (listener: () => void) => void;
  /** Where the agent writes a screenshot. The caller never chooses this path. */
  newOutputPath?: () => string;
  /** On-demand launcher for ScoutComputer.app. Wired automatically when using the live held connection. */
  launcher?: ScoutComputerLauncher | null;
  /** Optional policy provider (e.g. `() => operatorHub.computerPolicy()`). */
  policy?: () => ComputerPolicy;
  /** Optional browser supervision lease lifecycle limits and clock (for tests). */
  browserLease?: BrowserLeaseLifecycleConfig;
  /** Opens a compact Scout Computer setup URL on missing macOS permissions. Null disables; omitted defaults to `open` on live macOS hosts. */
  openSetupUrl?: ((url: string) => void | Promise<void>) | null;
  /** Minimum interval between automatic setup prompts for the same missing permission. */
  setupPromptCooldownMs?: number;
};

export type HostAgentComputer = {
  computerPolicy?: () => ComputerPolicy;
  /** `route` is "METHOD /v1/host-agent/computer/..."; `input` is the parsed body. */
  handle(route: string, input: unknown, caller?: HostAgentComputerCaller): Promise<HostAgentComputerAnswer>;
  /** Largest request body `route` reads, or undefined when it is not a route. */
  bodyLimit(route: string): number | undefined;
  /** Lease ids the runtime holds a secret for. Never the secrets or the tokens. */
  heldLeaseIds(): string[];
};

export const HOST_AGENT_COMPUTER_PREFIX = "/v1/host-agent/computer";
export const MESH_COMPUTER_RPC_PATH = "/v1/mesh/computer/rpc";
export const HOSTS_COMPUTER_RPC_PATH = "/v1/hosts/computer/rpc";

/**
 * Explicit allowlist of Scout Computer sub-routes reachable across trusted
 * control-tier mesh peers via POST /v1/mesh/computer/rpc (and symmetrically via
 * local POST /v1/hosts/computer/rpc).
 *
 * Host allowance store routes (/allowances, /allowances/remove,
 * /allowances/remove-all, /allowances/show) are deliberately excluded: peers
 * must never inspect or mutate the host's local allowance store or policy.
 */
export const MESH_COMPUTER_RPC_ALLOWED_ROUTES: ReadonlySet<string> = new Set([
  // Status / discovery / start
  "GET /capabilities",
  "POST /start",
  "GET /drive/status",
  "GET /browser-lease/status",
  "GET /wm/windows",
  // Leases
  "POST /drive/begin",
  "POST /drive/touch",
  "POST /drive/release",
  "POST /browser-lease/acquire",
  "POST /browser-lease/note",
  "POST /browser-lease/release",
  // Observe
  "POST /windows/list",
  "POST /windows/order",
  "POST /inspect",
  "POST /ocr",
  "POST /screenshot",
  // Windows & WM
  "POST /activate",
  "POST /window/frame",
  "POST /window/set-frame",
  "POST /wm/arrange",
  "POST /wm/stage",
  "POST /wm/undo",
  // Act
  "POST /click",
  "POST /scroll",
  "POST /drag",
  "POST /key",
  "POST /text",
  "POST /press",
  "POST /set-value",
  "POST /launch",
  // Agent Screen layers
  "POST /screen/open",
  "POST /screen/close",
  "POST /screen/status",
  "POST /screen/snapshot",
  "POST /screen/pip",
  "POST /screen/place",
  "POST /screen/focus",
  "POST /screen/share",
  "POST /screen/record/start",
  "POST /screen/record/stop",
  "POST /record/stop",
]);

/** Bounds on what crosses this route family in either direction. */
export const HOST_AGENT_COMPUTER_LIMITS = Object.freeze({
  bodyBytes: 4 * 1024,
  textBodyBytes: 64 * 1024,
  // The agent's own bounds, so a call that would be refused there is refused here first.
  textCharacters: 4_000,
  labelCharacters: 200,
  inspectDepth: 12,
  inspectNodes: 500,
  pointerMs: 5_000,
  shortString: 256,
  taskCharacters: 500,
  targets: 32,
  coordinate: 100_000,
  resultString: 2_048,
  resultFields: 32,
  resultPayload: 1024 * 1024,
  resultEntries: 2_000,
  leases: 64,
});

/**
 * Methods that exist only in a Scout Computer with leased computer use. An
 * agent that lists none of them predates this route family, and every route
 * here answers `host_agent_unsupported`, and the caller refuses the call.
 */
export const LEASED_COMPUTER_METHODS = Object.freeze([
  "windows.order", "windows.list", "ui.inspect", "capture.ocr", "allowances.show",
  "pointer.click", "pointer.scroll", "pointer.drag", "input.key", "input.text", "ui.press", "ui.setValue",
  "screen.open", "screen.close", "screen.status", "screen.snapshot", "screen.pip", "screen.record.start", "screen.record.stop",
  "screen.place", "screen.focus", "capture.recordStop", "screen.share",
] as const);

/**
 * The method a Scout Computer with shared agent screens lists. Without it the
 * agent would not read `sharing`, `joinScreen` or `joinRole`, so a share or a
 * join is refused here instead of running as something else.
 */
export const SHARED_SCREEN_METHOD = "screen.share";

/** The contract's bracket codes and the status each answers with. */
const AGENT_CODE_STATUS: Readonly<Record<string, number>> = Object.freeze({
  lease_unknown: 410,
  lease_pending: 409,
  lease_refused: 403,
  lease_ended: 410,
  lease_stopped: 410,
  secret_mismatch: 403,
  tier_not_granted: 403,
  target_not_covered: 403,
  target_protected: 403,
  secure_input: 403,
  accessibility_denied: 403,
  screen_recording_denied: 403,
  target_not_found: 404,
  invalid_params: 400,
  nobody_present: 503,
  prompt_limit: 429,
  helper_limit: 429,
  helper_failed: 502,
  screen_exists: 409,
  screen_not_open: 409,
  screen_busy: 409,
  agent_screen_not_ready: 409,
  window_occluded: 409,
  not_opener: 403,
  role_not_allowed: 403,
  member_limit: 409,
});


/** After one of these the lease can never act again, so its secret is dropped. */
const LEASE_OVER_CODES = new Set(["lease_unknown", "lease_refused", "lease_ended", "lease_stopped", "secret_mismatch"]);

const BRACKET_CODE = /^\[([a-z][a-z_]{0,39})\]\s*/;
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const LEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RECORDING_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Apps in one screen.open or screen.place: the agent's own cap. */
const SCREEN_APPS_MAX = 4;
const SCREEN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Who else may use an agent screen. The opener chooses; private when it does not say. */
const SCREEN_SHARING = ["private", "watch", "act"] as const;
/** What a second agent asks for when it joins a screen. */
const JOIN_ROLES = ["watch", "act"] as const;
/** The roles in a screen's member list. */
const MEMBER_ROLES = ["opener", "act", "watch"] as const;
/** Members of one screen, opener included: the agent's own cap. */
const SCREEN_MEMBERS_MAX = 4;
const MEMBER_NAME_MAX = 128;
const KEY_NAME = /^[A-Za-z0-9_+.-]{1,32}$/;
const MODIFIERS = new Set(["cmd", "command", "shift", "alt", "option", "ctrl", "control", "fn"]);
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

class InvalidInput extends Error {}

type Fields = Record<string, unknown>;

function text(input: Fields, key: string, options: { max?: number; pattern?: RegExp; required?: boolean; multiline?: boolean } = {}): string | undefined {
  const value = input[key];
  if (value === undefined || value === null) {
    if (options.required) throw new InvalidInput(`${key} is required.`);
    return undefined;
  }
  const max = options.max ?? HOST_AGENT_COMPUTER_LIMITS.shortString;
  if (typeof value !== "string" || !value || value.length > max) throw new InvalidInput(`${key} must be a string of 1 to ${max} characters.`);
  if (options.pattern && !options.pattern.test(value)) throw new InvalidInput(`${key} is not in the expected form.`);
  if (!options.multiline && /[\u0000-\u001f\u007f]/.test(value)) throw new InvalidInput(`${key} must not contain control characters.`);
  if (options.multiline && CONTROL_CHARACTERS.test(value)) throw new InvalidInput(`${key} must not contain control characters.`);
  return value;
}

function number(input: Fields, key: string, options: { min: number; max: number; integer?: boolean; required?: boolean }): number | undefined {
  const value = input[key];
  if (value === undefined || value === null) {
    if (options.required) throw new InvalidInput(`${key} is required.`);
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < options.min || value > options.max || (options.integer && !Number.isInteger(value))) {
    throw new InvalidInput(`${key} must be ${options.integer ? "a whole number" : "a number"} from ${options.min} to ${options.max}.`);
  }
  return value;
}

function choice<T extends string>(input: Fields, key: string, allowed: readonly T[], required = false): T | undefined {
  const value = input[key];
  if (value === undefined || value === null) {
    if (required) throw new InvalidInput(`${key} is required: ${allowed.join(" or ")}.`);
    return undefined;
  }
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new InvalidInput(`${key} must be ${allowed.join(" or ")}.`);
  return value as T;
}

function recordingFps(input: Fields): ComputerRecordingFps | undefined {
  const value = input.fps;
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isInteger(parsed) || !(COMPUTER_RECORDING_FPS as readonly number[]).includes(parsed)) {
    throw new InvalidInput(`fps must be one of ${COMPUTER_RECORDING_FPS.join(", ")}.`);
  }
  return parsed as ComputerRecordingFps;
}

function recordingFormatParams(input: Fields, includeSize: boolean): { codec?: ComputerRecordingCodec; fps?: ComputerRecordingFps; width?: number; height?: number } {
  const fidelity = choice(input, "fidelity", COMPUTER_RECORDING_FIDELITIES);
  const codec = choice(input, "codec", COMPUTER_RECORDING_CODECS);
  const fps = recordingFps(input);
  return resolveComputerRecordingOptions({ fidelity, codec, fps }, includeSize);
}

function flag(input: Fields, key: string): boolean | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw new InvalidInput(`${key} must be true or false.`);
  return value;
}

/** A list given as an array or as one comma-separated string. */
function list(input: Fields, key: string, max: number): string[] | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  const entries = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
  if (!entries || entries.length > max) throw new InvalidInput(`${key} must be a list of at most ${max} entries.`);
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") throw new InvalidInput(`${key} must be a list of strings.`);
    const trimmed = entry.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

const put = (params: Record<string, string>, key: string, value: string | number | boolean | undefined) => {
  if (value !== undefined) params[key] = String(value);
};

const point = (input: Fields, key: string, required = true) =>
  number(input, key, { min: -HOST_AGENT_COMPUTER_LIMITS.coordinate, max: HOST_AGENT_COMPUTER_LIMITS.coordinate, required });

/** `bundleId` (preferred) or `pid`; both may be given, and the agent resolves the app itself. */
function appTarget(input: Fields, params: Record<string, string>, options: { bundleOnly?: boolean } = {}): void {
  const bundleId = text(input, "bundleId", { pattern: BUNDLE_ID });
  const pid = options.bundleOnly ? undefined : number(input, "pid", { min: 1, max: 2_147_483_647, integer: true });
  if (!bundleId && pid === undefined) throw new InvalidInput(options.bundleOnly ? "bundleId is required." : "bundleId or pid is required.");
  put(params, "bundleId", bundleId);
  put(params, "pid", pid);
}

function screenId(input: Fields, params: Record<string, string>, required = true): void {
  put(params, "screenId", text(input, "screenId", { pattern: SCREEN_ID, required }));
}

/**
 * Apps whose open windows move to the agent's own screen: bundle ids only, at
 * most four. The agent moves an app only when the lease names it, so the
 * wildcard and the screen's own name are refused here, before the call.
 */
function screenApps(input: Fields, params: Record<string, string>, required: boolean): void {
  const apps = list(input, "apps", SCREEN_APPS_MAX);
  if (!apps?.length) {
    if (required || apps) throw new InvalidInput(`apps is required: a list of 1 to ${SCREEN_APPS_MAX} bundle ids.`);
    return;
  }
  for (const app of apps) {
    if (app === "any-app" || app === "agent-screen" || !BUNDLE_ID.test(app)) throw new InvalidInput(`apps must be bundle ids such as com.apple.Safari, at most ${SCREEN_APPS_MAX}.`);
  }
  params.apps = apps.join(",");
  // Pids pick one process of a named app (Scout's own browser, not the operator's
  // instance of the same app). The agent checks each one belongs to a named app.
  const pids = input.pids;
  if (pids === undefined || pids === null) return;
  const entries = Array.isArray(pids) ? pids : [pids];
  if (!entries.length || entries.length > SCREEN_APPS_MAX
    || !entries.every((pid) => typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 99_999_999)) {
    throw new InvalidInput(`pids must be a list of 1 to ${SCREEN_APPS_MAX} process ids, each of an app in apps.`);
  }
  params.pids = [...new Set(entries as number[])].join(",");
}

const capped = (value: unknown, max: number = HOST_AGENT_COMPUTER_LIMITS.resultString): string | undefined =>
  typeof value === "string" ? value.slice(0, max) : undefined;

/** Never copied from an agent result, whatever else is. */
const PRIVATE_RESULT_FIELDS = new Set(["leaseSecret", "driveToken", "authToken", "protocolVersion", "next"]);

/**
 * The string fields of an agent result, each capped, at most
 * `resultFields` of them. The agent adds fields over time (`count`, `screen`,
 * `toTarget`), so they are passed through rather than listed; `skip` names the
 * ones handled separately.
 */
function plain(result: Record<string, string>, skip: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let copied = 0;
  for (const [key, raw] of Object.entries(result)) {
    if (PRIVATE_RESULT_FIELDS.has(key) || skip.includes(key) || !/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(key)) continue;
    const value = capped(raw);
    if (value === undefined) continue;
    if ((copied += 1) > HOST_AGENT_COMPUTER_LIMITS.resultFields) break;
    out[key] = value;
  }
  return out;
}

/** A JSON value the agent sent as one string field; arrays are cut to the entry limit. */
function parsed(result: Record<string, string>, key: string): { value?: unknown; truncated?: boolean; unreadable?: boolean } {
  const raw = result[key];
  if (raw === undefined) return {};
  if (raw.length > HOST_AGENT_COMPUTER_LIMITS.resultPayload) return { unreadable: true };
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value) && value.length > HOST_AGENT_COMPUTER_LIMITS.resultEntries) {
      return { value: value.slice(0, HOST_AGENT_COMPUTER_LIMITS.resultEntries), truncated: true };
    }
    return { value };
  } catch {
    return { unreadable: true };
  }
}

class UnreadableResult extends Error {}

/** The plain fields, plus each of `keys` parsed from the JSON string the agent sent it as. */
function shaped(result: Record<string, string>, keys: readonly string[] = [], long: readonly string[] = []): Record<string, unknown> {
  const body = plain(result, [...keys, ...long]);
  for (const key of long) {
    const value = capped(result[key], HOST_AGENT_COMPUTER_LIMITS.resultPayload);
    if (value !== undefined) body[key] = value;
  }
  for (const key of keys) {
    const field = parsed(result, key);
    if (field.unreadable) throw new UnreadableResult(key);
    if (field.value !== undefined) body[key] = field.value;
    if (field.truncated) body.truncated = "true";
  }
  return body;
}

type Context = { newOutputPath: () => string };

// Older helpers do not tag all denials. Only methods with a known prerequisite
// can offer a passive hint; a lease tier alone never identifies a permission.
function legacyPermission(method: string): ComputerMissingPermission | undefined {
  switch (method) {
    case "capture.screenshotAppWindow": return "screen_recording";
    case "input.key": case "input.text":
    case "pointer.click": case "pointer.drag": case "pointer.scroll":
    case "ui.press": case "ui.setValue": return "accessibility";
  }
}

type Operation = {
  /** The agent method; the first one the agent lists is used. */
  methods: readonly string[];
  /** "required": the body names a lease the runtime holds. "none": the agent asks for the token only. */
  lease: "none" | "required";
  /** True for a method that does not depend on leased computer use being there: only the method itself is checked. */
  standalone?: boolean;
  bodyBytes?: number;
  timeoutMs?: number;
  /** A method the agent must also list for these params to mean what they say; without it the call is refused. */
  needs?(params: Record<string, string>): string | undefined;
  params(input: Fields, context: Context): Record<string, string>;
  result(result: Record<string, string>): Record<string, unknown>;
};

const fields = (result: Record<string, string>) => shaped(result);
const withElement = (result: Record<string, string>) => shaped(result, ["element"]);
/**
 * A screen's member list. It arrives as one JSON string: a list of
 * {name, role}. Only those two are copied: the name cut to its cap, the role
 * one of three words. The list says who can see the screen, so a list that
 * cannot be read whole (too long, more than four, an entry without a plain
 * name or a known role) is not given in part: `undefined` marks it unreadable.
 */
function screenMembers(raw: string): Array<{ name: string; role: string }> | undefined {
  let value: unknown;
  try { value = raw.length <= 8_192 ? JSON.parse(raw) : undefined; } catch { value = undefined; }
  if (!Array.isArray(value) || value.length > SCREEN_MEMBERS_MAX) return undefined;
  const members: Array<{ name: string; role: string }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const { name, role } = entry as Record<string, unknown>;
    if (typeof name !== "string" || !name.trim() || /[\u0000-\u001f\u007f]/.test(name)) return undefined;
    if (typeof role !== "string" || !(MEMBER_ROLES as readonly string[]).includes(role)) return undefined;
    members.push({ name: name.slice(0, MEMBER_NAME_MAX), role });
  }
  return members;
}

/**
 * A screen answer. `apps` arrives as one JSON string: a list of
 * {bundleId, onScreen, pid, windows}. Only those four are copied, each checked
 * for type, and the list is cut to the cap. Anything else unreadable is left out.
 * `sharing` is copied only when it is one of the three levels, and `members`
 * only as `screenMembers` reads it.
 */
function parseRectField(raw: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 512) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const x = typeof parsed.x === "number" ? parsed.x : Number(parsed.x);
    const y = typeof parsed.y === "number" ? parsed.y : Number(parsed.y);
    const width = typeof parsed.width === "number" ? parsed.width : Number(parsed.width);
    const height = typeof parsed.height === "number" ? parsed.height : Number(parsed.height);
    if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
      return { x, y, width, height };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function screenResult(result: Record<string, string>): Record<string, unknown> {
  const body = plain(result, ["apps", "sharing", "members", "frame", "crop"]);
  if ((SCREEN_SHARING as readonly string[]).includes(result.sharing as string)) body.sharing = result.sharing;
  const frame = parseRectField(result.frame);
  if (frame) body.frame = frame;
  const crop = parseRectField(result.crop);
  if (crop) body.crop = crop;
  if (typeof result.members === "string") {
    const members = screenMembers(result.members);
    if (members) body.members = members; else body.membersUnreadable = "true";
  }
  const raw = result.apps;
  if (typeof raw !== "string") return body;
  let value: unknown;
  try { value = raw.length <= 8_192 ? JSON.parse(raw) : undefined; } catch { value = undefined; }
  if (!Array.isArray(value)) { body.appsUnreadable = "true"; return body; }
  const apps: Array<Record<string, unknown>> = [];
  for (const entry of value.slice(0, SCREEN_APPS_MAX)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { bundleId, onScreen, pid, windows } = entry as Record<string, unknown>;
    if (typeof bundleId !== "string" || !BUNDLE_ID.test(bundleId)) continue;
    apps.push({
      bundleId,
      ...(typeof onScreen === "boolean" ? { onScreen } : {}),
      ...(typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? { pid } : {}),
      ...(typeof windows === "number" && Number.isInteger(windows) && windows >= 0 ? { windows } : {}),
    });
  }
  body.apps = apps;
  return body;
}
const screenOnly = (input: Fields) => { const params: Record<string, string> = {}; screenId(input, params); return params; };
const screenOptional = (input: Fields) => { const params: Record<string, string> = {}; screenId(input, params, false); return params; };

/** The leased operations: one route each, mirroring the wire contract's methods. */
const OPERATIONS: Readonly<Record<string, Operation>> = Object.freeze({
  "POST /windows/order": {
    methods: ["windows.order"], lease: "none",
    params(input) {
      const params: Record<string, string> = {};
      const bounds = input.bounds;
      if (bounds !== undefined && bounds !== null) {
        if (typeof bounds !== "object" || Array.isArray(bounds)) throw new InvalidInput("bounds must be an object with x, y, width and height.");
        const box = bounds as Fields;
        const size = (key: string) => number(box, key, { min: 1, max: HOST_AGENT_COMPUTER_LIMITS.coordinate, required: true });
        // The agent reads this one as "x,y,w,h".
        params.bounds = [point(box, "x"), point(box, "y"), size("width"), size("height")].join(",");
      }
      return params;
    },
    result: (result) => shaped(result, ["windows"]),
  },
  "POST /windows/list": {
    methods: ["windows.list"], lease: "required",
    params(input) { const params: Record<string, string> = {}; appTarget(input, params); return params; },
    result: (result) => shaped(result, ["windows"]),
  },
  "POST /inspect": {
    methods: ["ui.inspect"], lease: "required", timeoutMs: 20_000,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      put(params, "maxDepth", number(input, "maxDepth", { min: 1, max: HOST_AGENT_COMPUTER_LIMITS.inspectDepth, integer: true }));
      put(params, "maxNodes", number(input, "maxNodes", { min: 1, max: HOST_AGENT_COMPUTER_LIMITS.inspectNodes, integer: true }));
      return params;
    },
    result: (result) => shaped(result, ["nodes"]),
  },
  "POST /ocr": {
    methods: ["capture.ocr"], lease: "required", timeoutMs: 30_000,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      return params;
    },
    result: (result) => shaped(result, ["blocks"], ["text"]),
  },
  "POST /screenshot": {
    // The agent still serves a capture to a caller with no lease, until the
    // older path is removed. This route does not pass that on: it asks for a
    // lease, and sends the lease id and secret together, never one alone.
    methods: ["capture.screenshotAppWindow"], lease: "required", timeoutMs: 20_000,
    params(input, context) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      // The agent reads this one as `windowID`.
      put(params, "windowID", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      params.output = context.newOutputPath();
      return params;
    },
    result: fields,
  },
  "POST /click": {
    methods: ["pointer.click"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      put(params, "x", point(input, "x"));
      put(params, "y", point(input, "y"));
      const coordinateSpace = choice(input, "coordinateSpace", ["global", "windowLocal"]);
      const windowId = number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true });
      if (coordinateSpace === "windowLocal" && windowId === undefined) {
        throw new InvalidInput("windowId is required when coordinateSpace is windowLocal.");
      }
      put(params, "coordinateSpace", coordinateSpace);
      put(params, "windowId", windowId);
      put(params, "button", choice(input, "button", ["left", "right", "center"]));
      put(params, "clickCount", number(input, "clickCount", { min: 1, max: 3, integer: true }));
      put(params, "holdMs", number(input, "holdMs", { min: 0, max: HOST_AGENT_COMPUTER_LIMITS.pointerMs, integer: true }));
      put(params, "delivery", choice(input, "delivery", ["blink", "direct"]));
      return params;
    },
    result: fields,
  },
  "POST /scroll": {
    methods: ["pointer.scroll"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      put(params, "x", point(input, "x"));
      put(params, "y", point(input, "y"));
      const coordinateSpace = choice(input, "coordinateSpace", ["global", "windowLocal"]);
      const windowId = number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true });
      if (coordinateSpace === "windowLocal" && windowId === undefined) {
        throw new InvalidInput("windowId is required when coordinateSpace is windowLocal.");
      }
      put(params, "coordinateSpace", coordinateSpace);
      put(params, "windowId", windowId);
      put(params, "deltaX", point(input, "deltaX", false));
      put(params, "deltaY", point(input, "deltaY", false));
      return params;
    },
    result: fields,
  },
  "POST /drag": {
    methods: ["pointer.drag"], lease: "required", timeoutMs: 20_000,
    params(input) {
      const params: Record<string, string> = {};
      for (const key of ["fromX", "fromY", "toX", "toY"]) put(params, key, point(input, key));
      put(params, "durationMs", number(input, "durationMs", { min: 0, max: HOST_AGENT_COMPUTER_LIMITS.pointerMs, integer: true }));
      return params;
    },
    result: fields,
  },
  "POST /key": {
    methods: ["input.key"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      put(params, "key", text(input, "key", { pattern: KEY_NAME, required: true }));
      const modifiers = list(input, "modifiers", 8)?.map((modifier) => modifier.toLowerCase());
      if (modifiers?.some((modifier) => !MODIFIERS.has(modifier))) throw new InvalidInput(`modifiers must be from: ${[...MODIFIERS].join(", ")}.`);
      if (modifiers?.length) params.modifiers = modifiers.join(",");
      return params;
    },
    result: fields,
  },
  "POST /text": {
    methods: ["input.text"], lease: "required", timeoutMs: 20_000, bodyBytes: HOST_AGENT_COMPUTER_LIMITS.textBodyBytes,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      put(params, "text", text(input, "text", { max: HOST_AGENT_COMPUTER_LIMITS.textCharacters, required: true, multiline: true }));
      return params;
    },
    result: fields,
  },
  "POST /press": {
    methods: ["ui.press"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      put(params, "label", text(input, "label", { max: HOST_AGENT_COMPUTER_LIMITS.labelCharacters, required: true }));
      put(params, "role", text(input, "role", { max: 64 }));
      return params;
    },
    result: withElement,
  },
  "POST /set-value": {
    methods: ["ui.setValue"], lease: "required", timeoutMs: 15_000, bodyBytes: HOST_AGENT_COMPUTER_LIMITS.textBodyBytes,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      put(params, "label", text(input, "label", { max: HOST_AGENT_COMPUTER_LIMITS.labelCharacters, required: true }));
      put(params, "role", text(input, "role", { max: 64 }));
      const value = input.value;
      if (typeof value !== "string" || value.length > HOST_AGENT_COMPUTER_LIMITS.textCharacters || CONTROL_CHARACTERS.test(value)) {
        throw new InvalidInput(`value must be a string of at most ${HOST_AGENT_COMPUTER_LIMITS.textCharacters} characters.`);
      }
      params.value = value;
      return params;
    },
    result: withElement,
  },
  "POST /launch": {
    methods: ["app.launch"], lease: "required", timeoutMs: 20_000,
    params(input) { const params: Record<string, string> = {}; appTarget(input, params, { bundleOnly: true }); return params; },
    result: fields,
  },
  "POST /activate": {
    methods: ["app.activate"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      screenId(input, params, false);
      return params;
    },
    result: fields,
  },
  "POST /window/frame": {
    methods: ["window.getFrame"], lease: "required",
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      return params;
    },
    result: fields,
  },
  "POST /window/set-frame": {
    methods: ["window.setFrame"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      put(params, "x", point(input, "x"));
      put(params, "y", point(input, "y"));
      put(params, "width", number(input, "width", { min: 1, max: HOST_AGENT_COMPUTER_LIMITS.coordinate, required: true }));
      put(params, "height", number(input, "height", { min: 1, max: HOST_AGENT_COMPUTER_LIMITS.coordinate, required: true }));
      return params;
    },
    result: fields,
  },
  "POST /screen/open": {
    methods: ["screen.open"], lease: "required", timeoutMs: 20_000,
    // An agent without shared screens opens every screen private, so only the other two levels need it.
    needs: (params) => params.sharing && params.sharing !== "private" ? SHARED_SCREEN_METHOD : undefined,
    params(input) {
      const params: Record<string, string> = {};
      // The agent's own bounds for its screen.
      const width = number(input, "width", { min: 640, max: 3_840, integer: true });
      const height = number(input, "height", { min: 400, max: 2_160, integer: true });
      if ((width === undefined) !== (height === undefined)) throw new InvalidInput("width and height must be given together.");
      const pip = flag(input, "pip");
      if (pip !== undefined) params.pip = pip ? "on" : "off";
      const record = flag(input, "record");
      put(params, "record", record);
      const format = recordingFormatParams(input, Boolean(record) && width === undefined);
      if ((format.codec !== undefined || format.fps !== undefined) && !record) {
        throw new InvalidInput("fidelity, codec, and fps on screen open require record: true.");
      }
      put(params, "width", width ?? format.width);
      put(params, "height", height ?? format.height);
      if (record) {
        put(params, "codec", format.codec);
        put(params, "fps", format.fps);
      }
      // The named apps' open windows move to the agent's own screen, and go back when the run ends.
      screenApps(input, params, false);
      // Who else may use the screen. Left out, the agent opens it private.
      put(params, "sharing", choice(input, "sharing", SCREEN_SHARING));
      return params;
    },
    result: screenResult,
  },
  "POST /screen/share": {
    // Changes who else may use the screen. The agent takes it only from the lease that opened the screen.
    methods: [SHARED_SCREEN_METHOD], lease: "required", timeoutMs: 20_000,
    params(input) {
      const params: Record<string, string> = {};
      screenId(input, params, false);
      put(params, "sharing", choice(input, "sharing", SCREEN_SHARING, true));
      return params;
    },
    result: screenResult,
  },
  "POST /screen/place": {
    methods: ["screen.place"], lease: "required", timeoutMs: 20_000,
    params(input) {
      const params: Record<string, string> = {};
      screenId(input, params, false);
      screenApps(input, params, true);
      return params;
    },
    result: screenResult,
  },
  "POST /screen/focus": {
    methods: ["screen.focus"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      screenId(input, params, false);
      appTarget(input, params);
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      return params;
    },
    result: screenResult,
  },
  "POST /record/stop": {
    // Ends one window or region recording begun under this lease, named by the
    // recordingId its start returned. The agent waits for its helper to finish
    // the movie. Without a recordingId the route stops the lease's agent-screen
    // recording instead (see handle): the caller of screen.open with record, or
    // of screen.record.start, was never given a recordingId.
    methods: ["capture.recordStop"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params: Record<string, string> = {};
      put(params, "recordingId", text(input, "recordingId", { pattern: RECORDING_ID, required: true }));
      return params;
    },
    result: fields,
  },
  "POST /screen/close": { methods: ["screen.close"], lease: "required", timeoutMs: 15_000, params: screenOnly, result: screenResult },
  "POST /screen/status": { methods: ["screen.status"], lease: "required", params: screenOnly, result: screenResult },
  "POST /screen/snapshot": {
    methods: ["screen.snapshot"], lease: "required", timeoutMs: 15_000,
    params(input) {
      // A lease has one screen, so the id may be left out.
      const params: Record<string, string> = {};
      screenId(input, params, false);
      // One window of the screen, or the whole of it.
      put(params, "windowId", number(input, "windowId", { min: 1, max: 4_294_967_295, integer: true }));
      put(params, "full", flag(input, "full"));
      return params;
    },
    result: screenResult,
  },
  "POST /screen/pip": { methods: ["screen.pip"], lease: "required", params: screenOnly, result: screenResult },
  // A lease has one agent screen, so the id may be left out; the agent finds the lease's own screen.
  "POST /screen/record/start": {
    methods: ["screen.record.start"], lease: "required", timeoutMs: 15_000,
    params(input) {
      const params = screenOptional(input);
      const format = recordingFormatParams(input, false);
      put(params, "codec", format.codec);
      put(params, "fps", format.fps);
      return params;
    },
    result: screenResult,
  },
  "POST /screen/record/stop": { methods: ["screen.record.stop"], lease: "required", timeoutMs: 30_000, params: screenOptional, result: screenResult },
});

const ALLOWANCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

// The operator's allowance list in Scout Computer: read it, take entries
// away, or ask Scout Computer to show it. There is no route that adds an
// allowance and there must never be one: only the operator's own click in
// Scout Computer's prompt adds one.
const ALLOWANCE_OPERATIONS: Readonly<Record<string, Operation>> = Object.freeze({
  "GET /allowances": {
    methods: ["allowances.list"], lease: "none", standalone: true,
    params: () => ({}),
    result: (result) => shaped(result, ["allowances", "unanswered"]),
  },
  "POST /allowances/remove": {
    methods: ["allowances.remove"], lease: "none", standalone: true,
    params(input) { return { id: text(input, "id", { pattern: ALLOWANCE_ID, required: true })! }; },
    result: fields,
  },
  "POST /allowances/remove-all": { methods: ["allowances.removeAll"], lease: "none", standalone: true, params: () => ({}), result: fields },
  "POST /allowances/show": { methods: ["allowances.show"], lease: "none", standalone: true, params: () => ({}), result: fields },
});

export { ARRANGE_WINDOWS_MAX, WINDOW_SLOTS };

// Arranging windows. The operator decided that this asks for nothing, so there
// is no lease: which apps have windows and where, moving those windows, and
// putting them back. No title and no content crosses these routes, nothing is
// raised or focused, and the agent leaves out protected apps and agent screens.
const WM_OPERATIONS: Readonly<Record<string, Operation>> = Object.freeze({
  "GET /wm/windows": {
    methods: ["wm.list"], lease: "none", standalone: true,
    params: () => ({}),
    result: (result) => shaped(result, ["windows", "displays"]),
  },
  "POST /wm/arrange": {
    methods: ["wm.arrange"], lease: "none", standalone: true, timeoutMs: 30_000,
    params(input) {
      const ids = input.windowIds;
      if (!Array.isArray(ids) || !ids.length || ids.length > ARRANGE_WINDOWS_MAX || new Set(ids).size !== ids.length
        || ids.some((id) => !Number.isInteger(id) || id < 1 || id > 4_294_967_295)) {
        throw new InvalidInput(`windowIds is required: 1 to ${ARRANGE_WINDOWS_MAX} window numbers, each once.`);
      }
      const params: Record<string, string> = { windowIds: ids.join(",") };
      put(params, "region", choice(input, "region", WINDOW_SLOTS));
      put(params, "display", number(input, "display", { min: 0, max: 31, integer: true }));
      return params;
    },
    result: (result) => shaped(result, ["windows"]),
  },
  // Each window goes to a part of its display, as fractions, and the windows
  // come forward. The active app keeps the keyboard.
  "POST /wm/stage": {
    methods: ["wm.stage"], lease: "none", standalone: true, timeoutMs: 30_000,
    params(input) {
      const entries = input.placements;
      if (!Array.isArray(entries) || !entries.length || entries.length > ARRANGE_WINDOWS_MAX) {
        throw new InvalidInput(`placements is required: 1 to ${ARRANGE_WINDOWS_MAX} windows.`);
      }
      const seen = new Set<number>();
      const placements = entries.map((entry: unknown) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new InvalidInput("Each placement is an object.");
        const fields = entry as Fields;
        const id = number(fields, "windowId", { min: 1, max: 4_294_967_295, integer: true, required: true })!;
        if (seen.has(id)) throw new InvalidInput("A window may be placed once.");
        seen.add(id);
        const x = number(fields, "x", { min: 0, max: 1, required: true })!;
        const y = number(fields, "y", { min: 0, max: 1, required: true })!;
        const w = number(fields, "w", { min: 0.05, max: 1, required: true })!;
        const h = number(fields, "h", { min: 0.05, max: 1, required: true })!;
        if (x + w > 1.0001 || y + h > 1.0001) throw new InvalidInput("A placement must stay on its display.");
        return `${id}:${[x, y, w, h].map((value) => Number(value.toFixed(6))).join(",")}`;
      });
      const params: Record<string, string> = { placements: placements.join(";") };
      put(params, "display", number(input, "display", { min: 0, max: 31, integer: true }));
      put(params, "raise", flag(input, "raise"));
      return params;
    },
    result: (result) => shaped(result, ["windows", "covering"]),
  },
  // The agent calls it restore: on the agent, only the prompt's own Undo is an undo.
  "POST /wm/undo": {
    methods: ["wm.restore"], lease: "none", standalone: true, timeoutMs: 30_000,
    params: () => ({}),
    result: (result) => shaped(result, ["windows"]),
  },
});

const ALL_OPERATIONS: Readonly<Record<string, Operation>> = Object.freeze({ ...OPERATIONS, ...ALLOWANCE_OPERATIONS, ...WM_OPERATIONS });

const DRIVE_ROUTES = [
  "GET /capabilities",
  "POST /start",
  "GET /drive/status",
  "POST /drive/begin",
  "POST /drive/touch",
  "POST /drive/release",
  "GET /browser-lease/status",
  "POST /browser-lease/acquire",
  "POST /browser-lease/note",
  "POST /browser-lease/release",
] as const;

/** Every route of the family, as "METHOD /v1/host-agent/computer/...". */
export const HOST_AGENT_COMPUTER_ROUTES: readonly string[] = Object.freeze(
  [...DRIVE_ROUTES, ...Object.keys(ALL_OPERATIONS)].map((route) => route.replace(" ", ` ${HOST_AGENT_COMPUTER_PREFIX}`)),
);

const LEASE_FIELDS = ["leaseId", "agent", "task", "mode", "status", "consent", "screen", "startedAt", "lastActAt", "releasedAt", "outcome", "summary", "endReason", "watchActivity"] as const;

/** The parts of the agent's lease record a caller may see. Unknown fields are not copied. */
function leaseSummary(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Fields;
  if (typeof raw.leaseId !== "string" || !LEASE_ID.test(raw.leaseId)) return null;
  const out: Record<string, unknown> = {};
  for (const key of LEASE_FIELDS) {
    const field = capped(raw[key], 512);
    if (field !== undefined) out[key] = field;
  }
  for (const key of ["targets", "tiers"] as const) {
    const entries = raw[key];
    if (Array.isArray(entries)) out[key] = entries.filter((entry): entry is string => typeof entry === "string").slice(0, HOST_AGENT_COMPUTER_LIMITS.targets).map((entry) => entry.slice(0, 255));
  }
  if (typeof raw.pointerControl === "boolean") out.pointerControl = raw.pointerControl;
  Object.assign(out, joined(raw));
  return out;
}

/**
 * The screen a lease joined and its role there, as the agent reports them once
 * the join is accepted. Both or neither, each checked; anything else is left out.
 */
function joined(raw: Fields): { screenId?: string; joinRole?: string } {
  const { screenId: screen, joinRole: role } = raw;
  if (typeof screen !== "string" || !SCREEN_ID.test(screen)) return {};
  if (typeof role !== "string" || !(JOIN_ROLES as readonly string[]).includes(role)) return {};
  return { screenId: screen, joinRole: role };
}

const csv = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((entry) => entry.trim().slice(0, 255)).filter(Boolean).slice(0, HOST_AGENT_COMPUTER_LIMITS.targets);

export function createHostAgentComputer(deps: HostAgentComputerDeps = {}): HostAgentComputer {
  let call = deps.call;
  let onAgentClose = deps.onAgentClose;
  let launcher: ScoutComputerLauncher | null = deps.launcher === undefined ? null : deps.launcher;
  if (!call) {
    const connection = new HeldComputerAgentConnection();
    call = connection.call;
    onAgentClose = (listener) => { connection.onClose(listener); };
    if (deps.launcher === undefined) {
      launcher = createScoutComputerLauncher({
        probeReady: async () => (await call!("ping", {}, { timeoutMs: 1_500 })).ok,
      });
    }
  }
  const context: Context = { newOutputPath: deps.newOutputPath ?? (() => join(tmpdir(), `scout-computer-${randomUUID()}.png`)) };

  /** Lease id to the agent's secret, the hash of the caller's drive token, and its bound screen. Memory only; see the note at the top of this file. */
  const held = new Map<string, { secret: string; tokenHash: Buffer; screen: "agent" | "live"; agent: string; begunAt: number; pendingAtBegin: boolean }>();
  /**
   * How leases this runtime held ended, as Scout Computer last said.
   * Scout Computer forgets an ended lease a few seconds after it ends, and
   * then answers lease_unknown for it; this keeps the reason so a later answer
   * can say why. No secrets: what drive status lists, and the hash of the
   * caller's drive token, so only the caller who began the lease is told here.
   */
  const endings = new Map<string, { ending: ComputerLeaseEnding; tokenHash: Buffer }>();
  const ENDINGS_KEPT = 64;
  let onRememberEnding: ((leaseId: string, ending: ComputerLeaseEnding) => void) | undefined;
  /** Ends a held lease here: its secret is dropped and the reason is kept. */
  function rememberEnding(leaseId: string, ending: ComputerLeaseEnding): void {
    const entry = held.get(leaseId);
    if (!entry) return;
    held.delete(leaseId);
    endings.delete(leaseId);
    endings.set(leaseId, { ending, tokenHash: entry.tokenHash });
    if (endings.size > ENDINGS_KEPT) endings.delete(endings.keys().next().value!);
    onRememberEnding?.(leaseId, ending);
  }
  /** The answer for a call under a lease that is over, with why it ended. */
  function endedAnswer(ending: ComputerLeaseEnding): HostAgentComputerAnswer {
    const { code, detail, next } = describeComputerLeaseEnding(ending);
    return { status: AGENT_CODE_STATUS[code]!, body: scrubbed({ error: code, retryable: false, detail, next, ended: ending }) };
  }
  const secrets = {
    get size() { return held.size; },
    values: () => [...held.values()].map((entry) => entry.secret),
    keys: () => held.keys(),
    has: (leaseId: string) => held.has(leaseId),
    delete: (leaseId: string) => held.delete(leaseId),
    clear: () => held.clear(),
  };
  const DRIVE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
  const hashToken = (token: string) => createHash("sha256").update(token).digest();
  const NO_LEASE_HASH = hashToken(randomBytes(32).toString("base64url"));
  const TOKEN_REQUIRED: HostAgentComputerAnswer = { status: 403, body: { error: "drive_token_required", detail: "This route needs leaseId and the driveToken that drive begin returned for it." } };
  const TOKEN_MISMATCH: HostAgentComputerAnswer = {
    status: 403,
    body: { error: "drive_token_mismatch", detail: "The drive token does not match a lease the runtime holds. If the runtime restarted or the lease ended, begin again." },
  };

  /**
   * The agent's secret for `leaseId`, or the refusal. The answer for a wrong
   * token is the same as for a lease that does not exist, and the comparison
   * takes the same time either way. The right token for a lease that ended is
   * told how it ended.
   */
  function unlock(leaseId: string, input: Fields): { secret: string } | HostAgentComputerAnswer {
    const token = input.driveToken;
    if (token === undefined || token === null || token === "") return TOKEN_REQUIRED;
    const entry = held.get(leaseId);
    const presented = hashToken(typeof token === "string" && DRIVE_TOKEN.test(token) ? token : "");
    const over = entry ? undefined : endings.get(leaseId);
    const matches = timingSafeEqual(presented, entry?.tokenHash ?? over?.tokenHash ?? NO_LEASE_HASH);
    if (over && matches) return endedAnswer(over.ending);
    return entry && matches ? { secret: entry.secret } : TOKEN_MISMATCH;
  }
  let methods: ReadonlySet<string> | null = null;
  let agentBuild: { bundlePath?: string; binaryMtimeMs?: number; pid?: number; version?: string } | undefined;
  let methodsGeneration = 0;
  let pendingMethodsProbe: Promise<ReadonlySet<string> | HostAgentComputerAnswer> | null = null;

  function parsePingBuild(result: Record<string, string> | undefined): { bundlePath?: string; binaryMtimeMs?: number; pid?: number; version?: string } | undefined {
    if (!result) return undefined;
    const next: { bundlePath?: string; binaryMtimeMs?: number; pid?: number; version?: string } = {};
    const bundlePath = capped(result.bundlePath ?? result.agentBundlePath, 512);
    if (bundlePath) next.bundlePath = bundlePath;
    const rawMtime = result.binaryMtimeMs ?? result.agentBinaryMtimeMs;
    if (typeof rawMtime === "string" && rawMtime.trim()) {
      const mtime = Number(rawMtime);
      if (Number.isFinite(mtime) && mtime > 0) next.binaryMtimeMs = mtime;
    }
    const rawPid = result.pid ?? result.agentPid;
    if (typeof rawPid === "string" && rawPid.trim()) {
      const pid = Number(rawPid);
      if (Number.isInteger(pid) && pid > 0) next.pid = pid;
    }
    const version = capped(result.version ?? result.agentVersion, 64);
    if (version) next.version = version;
    return Object.keys(next).length > 0 ? next : undefined;
  }

  onAgentClose?.(() => {
    // The agent cancels a connection's leases when the connection closes, and
    // a restarted agent may have different methods.
    methodsGeneration += 1;
    clearBrowserLeasesLocal();
    secrets.clear();
    methods = null;
    agentBuild = undefined;
    pendingMethodsProbe = null;
  });

  /** No held secret may leave in a response, whatever field the agent put it in. */
  function scrubbed<T extends Record<string, unknown>>(body: T): T {
    if (secrets.size === 0) return body;
    let serialized = JSON.stringify(body);
    let found = false;
    for (const secret of secrets.values()) {
      const needle = JSON.stringify(secret).slice(1, -1);
      if (needle && serialized.includes(needle)) { serialized = serialized.split(needle).join("[redacted]"); found = true; }
    }
    return found ? JSON.parse(serialized) as T : body;
  }

  function noAnswer(reply: HeldAgentReply): HostAgentComputerAnswer {
    switch (reply.failure) {
      case "busy":
        return { status: 503, body: { error: "host_agent_busy", retryable: true, detail: "The runtime has too many Scout Computer calls waiting. Retry shortly.", next: "Retry the call shortly." } };
      case "timeout":
        return { status: 502, body: { error: "host_agent_timeout", retryable: true, detail: "Scout Computer did not answer in time. Whether the call took effect is unknown; check before retrying.", next: "Check state with scua_status before retrying." } };
      case "closed":
        return { status: 503, body: { error: "host_agent_unavailable", retryable: true, detail: "The connection to Scout Computer closed. Its leases have ended; begin again.", next: "Begin a new lease with scua_drive_begin and retry." } };
      default:
        return { status: 503, body: { error: "host_agent_unavailable", retryable: true, detail: "Scout Computer is not running or not reachable on this machine.", next: "Retry once or run `scout computer start` if it stays unreachable." } };
    }
  }

  const defaultOpenSetupUrl: ((url: string) => void | Promise<void>) | null = deps.openSetupUrl !== undefined
    ? deps.openSetupUrl
    : (!deps.call && process.platform === "darwin"
        ? (setupUrl: string) => openScoutComputerSetupUrl(setupUrl)
        : null);
  const setupPromptCooldownMs = deps.setupPromptCooldownMs ?? 15_000;
  // Coalesce only presentation, never the agent calls, grants or drive tokens.
  const setupPromptedAt = new Map<ComputerMissingPermission, number>();
  const setupPromptsInFlight = new Set<ComputerMissingPermission>();

  async function operationSetup(permission: ComputerMissingPermission, leaseId: string | undefined, operation: "link" | "leased" | "snapshot") {
    const setupUrl = buildComputerSetupUrl([permission]);
    const guidance = {
      missingPermissions: [permission],
      setupUrl,
      setupPrompted: false,
      next: `Grant ${permission} in the Scout Computer setup card (${setupUrl}) and retry.`,
    };
    // Standalone operations and rolled-back browser opens have no live drive to prompt for.
    if (operation === "link") return guidance;
    if (!leaseId) return {};
    const entry = held.get(leaseId);
    if (!entry) return {};

    if (operation === "snapshot") {
      const permissions = await call!("permissions.snapshot", {}, { timeoutMs: 1_500 }).catch(() => null);
      const field = permission === "accessibility" ? "accessibility" : "screenRecording";
      if (!permissions?.ok || permissions.result?.[field] !== "denied" || held.get(leaseId) !== entry) return {};
    }

    // Check after the snapshot: consent or the held connection may have changed.
    const reply = await call!("drive.status", {}, { timeoutMs: 1_500 }).catch(() => null);
    if (!reply?.ok || held.get(leaseId) !== entry) return {};
    const snapshot = parsed(reply.result ?? {}, "snapshot").value as Fields | null;
    const lease = Array.isArray(snapshot?.leases)
      ? snapshot.leases.find((item) => item?.leaseId === leaseId)
      : null;
    if (!lease || lease.releasedAt || lease.status !== "driving"
      || ((entry.pendingAtBegin || lease.consent !== undefined) && lease.consent !== "active")) return {};

    // A missing prerequisite does not prove why the operation failed or
    // whether input took effect. Never launch setup or advise a blind retry.
    if (operation === "snapshot") {
      return { ...guidance, next: `Review ${permission} in Scout Computer setup (${setupUrl}). Check the operation result before retrying.` };
    }

    const last = setupPromptedAt.get(permission);
    if (!defaultOpenSetupUrl || setupPromptsInFlight.has(permission)
      || (last !== undefined && Date.now() - last < setupPromptCooldownMs)) return guidance;
    setupPromptsInFlight.add(permission);
    try {
      await defaultOpenSetupUrl(setupUrl);
      setupPromptedAt.set(permission, Date.now());
      guidance.setupPrompted = true;
    } catch {
      // A failed launch leaves the link usable and the next attempt free to retry.
    } finally {
      setupPromptsInFlight.delete(permission);
    }
    return guidance;
  }

  /** Maps by the bracket code only. The agent's prose is carried as detail, never read. */
  async function refused(
    reply: HeldAgentReply, leaseId?: string, operation?: "link" | "leased", fallback?: ComputerMissingPermission,
  ): Promise<HostAgentComputerAnswer> {
    if (reply.failure) return noAnswer(reply);
    const message = typeof reply.error === "string" ? reply.error : "";
    const code = BRACKET_CODE.exec(message)?.[1];
    const detail = message.replace(BRACKET_CODE, "").slice(0, HOST_AGENT_COMPUTER_LIMITS.resultString);
    if (code === "unsupported") {
      // The agent has no such method, or removed it and names the replacement.
      return { status: 503, body: scrubbed({ error: "host_agent_unsupported", ...(detail ? { detail } : {}) }) };
    }
    const permission = code === "accessibility_denied" ? "accessibility"
      : code === "screen_recording_denied" ? "screen_recording" : undefined;
    const setupFields = operation && permission ? await operationSetup(permission, leaseId, operation) : {};
    const status = code ? AGENT_CODE_STATUS[code] : undefined;
    if (!code) {
      const hint = fallback && message.trim() && !message.trimStart().startsWith("[")
        ? await operationSetup(fallback, leaseId, "snapshot") : {};
      return { status: 502, body: scrubbed({ error: "host_agent_error", detail: detail || "Scout Computer refused the call without a reason.", ...hint }) };
    }
    if (status === undefined) {
      // A code newer than this list: still a 502, but the code is passed on so it can be read.
      return { status: 502, body: scrubbed({ error: code, ...(detail ? { detail } : {}), ...setupFields }) };
    }
    if (leaseId && (code === "lease_stopped" || code === "lease_refused")) {
      // The code alone says the operator ended it. The answer keeps that and offers no way to ask again.
      const ending: ComputerLeaseEnding = { endReason: code === "lease_stopped" ? "operator_stop" : "consent_refused" };
      const answer = endedAnswer(ending);
      const known = leaseEndNote(leaseId, code);
      rememberEnding(leaseId, ending);
      return { status: answer.status, body: { ...answer.body, ...known } };
    }
    const over = leaseId && LEASE_OVER_CODES.has(code) ? leaseEndNote(leaseId, code) : {};
    const answer = { status, body: scrubbed({ error: code, ...(detail ? { detail } : {}), ...over, ...setupFields }) };
    if (leaseId && code === "lease_ended") rememberEnding(leaseId, { status: "ended", ...(detail ? { summary: detail } : {}) });
    else if (leaseId && LEASE_OVER_CODES.has(code)) secrets.delete(leaseId);
    return answer;
  }

  /**
   * What the runtime knows about a lease the agent says is over: how long ago
   * it was begun, and whether the operator was still to answer at begin. Scout
   * Computer keeps an ended lease for only a few seconds and then answers
   * lease_unknown, so without this a lease that ended would just vanish. The
   * reason is not known here, so the note does not guess at one: the operator
   * may have refused or stopped the lease.
   */
  function leaseEndNote(leaseId: string, code: string): Record<string, unknown> {
    const entry = held.get(leaseId);
    const note: Record<string, unknown> = {};
    if (entry) {
      const seconds = Math.max(0, Math.round((Date.now() - entry.begunAt) / 1000));
      note.begunSecondsAgo = seconds;
      if (entry.pendingAtBegin) note.consentPendingAtBegin = true;
      if (code === "lease_unknown") {
        note.hint = `Scout Computer has no record of the lease: it ended more than a few seconds ago (Scout Computer forgets an ended lease ${LEASE_LIMITS_SECONDS.endedKept} s after it ends), or it was begun on a connection that has since closed.`
          + (entry.pendingAtBegin
            ? ` The operator was still to answer when it was begun ${seconds} s ago; a request they do not answer ends after ${LEASE_LIMITS_SECONDS.pendingConsent} s, and they may also have refused it. Check with them before asking again.`
            : " Check scua_drive_status for why before beginning another.");
      }
    }
    return note;
  }

  function activePolicy(caller?: HostAgentComputerCaller): ComputerPolicy | null {
    return caller?.policy ?? deps.policy?.() ?? null;
  }

  function callerAgent(input: Fields | undefined, caller?: HostAgentComputerCaller): { agent: string; identityVerified: boolean } {
    if (caller?.identityVerified && caller.agent?.trim()) {
      return { agent: caller.agent.trim().toLowerCase(), identityVerified: true };
    }
    const fromBody = typeof input?.agent === "string" && input.agent.trim() ? input.agent.trim() : undefined;
    const raw = fromBody ?? caller?.agent?.trim() ?? "scout";
    return { agent: raw.toLowerCase(), identityVerified: caller?.identityVerified === true };
  }

  function checkPolicy(
    capability: ComputerPolicyCapability,
    input: Fields | undefined,
    caller?: HostAgentComputerCaller,
  ): HostAgentComputerAnswer | null {
    const policy = activePolicy(caller);
    if (!policy) return caller?.trustedPeer || caller?.local === false
      ? { status: 403, body: { error: "policy_denied" } }
      : null;
    const { agent, identityVerified } = callerAgent(input, caller);
    const local = caller?.local ?? true;
    const verdict = evaluateComputerPolicy(policy, {
      agent,
      local,
      identityVerified,
      ...(caller?.trustedPeer ? { trustedPeer: true } : {}),
    }, capability);
    if (verdict.effect === "allow") return null;
    const detail = capability === "live_desktop"
      ? (verdict.identityVerified
          ? `Agent "${verdict.agent}" is not allowed to use Scout Computer on the live desktop by policy (${verdict.reason}). Use screen: "agent" for the off-screen Agent Screen, or ask the operator to allow live_desktop.`
          : `Unverified local session "${verdict.agent}" cannot use Scout Computer on the live desktop by policy (${verdict.reason}). Use screen: "agent" for the off-screen Agent Screen, or run as a Scout-verified session.`)
      : `Agent "${verdict.agent}" is not allowed to use Scout Computer capability "${capability}" by policy (${verdict.reason}).`;
    const next = verdict.identityVerified
      ? (capability === "live_desktop"
          ? `Use screen: "agent" for the off-screen Agent Screen, or propose live desktop access via hub_propose_change (kind: "computer-policy") or \`scout computer policy allow --agent ${verdict.agent} --capability live_desktop --propose --rationale "..."\`.`
          : `Inspect with \`scout computer policy show\` or propose access via hub_propose_change (kind: "computer-policy") or \`scout computer policy allow --agent ${verdict.agent} --capability ${capability} --propose --rationale "..."\`.`)
      : (capability === "live_desktop"
          ? `Use screen: "agent" for the off-screen Agent Screen, or inspect policy with \`scout computer policy show\`.`
          : `Inspect policy with \`scout computer policy show\`.`);
    return {
      status: 403,
      body: {
        error: "computer_policy_denied",
        retryable: false,
        detail,
        agent: verdict.agent,
        identityVerified: verdict.identityVerified,
        capability,
        reason: verdict.reason,
        next,
      },
    };
  }

  /** Status, window-order, and auto-start are allowed whenever either agent_screen or live_desktop is permitted. */
  function checkAnyComputerAccess(
    input: Fields | undefined,
    caller?: HostAgentComputerCaller,
  ): HostAgentComputerAnswer | null {
    const agentScreenDenied = checkPolicy("agent_screen", input, caller);
    if (!agentScreenDenied) return null;
    const liveDesktopDenied = checkPolicy("live_desktop", input, caller);
    if (!liveDesktopDenied) return null;
    return agentScreenDenied;
  }

  function capabilityForRoute(key: string, input: Fields | undefined): ComputerPolicyCapability | "any" {
    if (
      key === "POST /start"
      || key === "GET /capabilities"
      || key === "GET /drive/status"
      || key === "GET /browser-lease/status"
      || key === "GET /allowances"
      || key === "GET /wm/windows"
      || key === "POST /windows/order"
    ) {
      return "any";
    }
    if (key === "POST /drive/begin") {
      return input?.screen === "live" ? "live_desktop" : "agent_screen";
    }
    if (key.startsWith("POST /browser-lease/")) {
      return "agent_screen";
    }
    if (key.startsWith("POST /screen/") || key === "POST /record/stop") {
      return "agent_screen";
    }
    if (typeof input?.leaseId === "string") {
      const lease = held.get(input.leaseId);
      if (lease?.screen === "live") return "live_desktop";
    }
    return "agent_screen";
  }

  async function ensureAgentStarted(
    options: { wait?: boolean; timeoutMs?: number },
    input: Fields | undefined,
    caller?: HostAgentComputerCaller,
  ): Promise<HostAgentComputerAnswer> {
    const denied = checkAnyComputerAccess(input, caller);
    if (denied) return denied;
    const pingGen = methodsGeneration;
    const ping = await call!("ping", {}, { timeoutMs: 2_000 });
    if (ping.ok) {
      const have = new Set((ping.result?.methods ?? "").split(",").map((name) => name.trim()).filter(Boolean));
      if (methodsGeneration === pingGen) {
        methods = have;
        agentBuild = parsePingBuild(ping.result);
      }
      return {
        status: 200,
        body: { ok: true, started: false, alreadyRunning: true, reachable: true, state: "ready", method: "already_running" },
      };
    }
    if (!launcher) {
      return {
        status: 503,
        body: { error: "host_agent_unavailable", retryable: false, detail: "Scout Computer is not running and automatic launch is unavailable on this runtime." },
      };
    }
    const result = await launcher.ensureStarted({
      wait: options.wait ?? true,
      timeoutMs: options.timeoutMs ?? 8_000,
    });
    if (!result.ok) {
      const retryable = result.code === "host_agent_starting" || result.code === "host_agent_unavailable";
      const next = result.code === "host_agent_starting"
        ? "Retry the call in a moment; Scout Computer is warming up."
        : result.code === "host_agent_not_installed"
          ? "Install Scout Desktop (`scout desktop install`) or set SCOUT_COMPUTER_APP_PATH."
          : undefined;
      return {
        status: 503,
        body: {
          error: result.code,
          retryable,
          detail: result.detail,
          ...(next ? { next } : {}),
          ...(result.bundlePath ? { bundlePath: result.bundlePath } : {}),
        },
      };
    }
    methodsGeneration += 1;
    methods = null;
    agentBuild = undefined;
    pendingMethodsProbe = null;
    return {
      status: 200,
      body: {
        ok: true,
        started: result.started,
        alreadyRunning: result.alreadyRunning,
        reachable: result.state === "ready",
        state: result.state,
        method: result.method,
        ...(result.bundlePath ? { bundlePath: result.bundlePath } : {}),
      },
    };
  }

  async function agentMethods(options: { autoStart?: boolean; input?: Fields; caller?: HostAgentComputerCaller; forceRefresh?: boolean } = {}): Promise<ReadonlySet<string> | HostAgentComputerAnswer> {
    if (methods && !options.forceRefresh) return methods;
    if (pendingMethodsProbe && !options.autoStart && !options.forceRefresh) return pendingMethodsProbe;
    const probeGen = methodsGeneration;
    const runProbe = async (): Promise<ReadonlySet<string> | HostAgentComputerAnswer> => {
      let reply = await call!("ping", {}, { timeoutMs: 3_000 });
      if (!reply.ok && reply.failure === "unreachable" && options.autoStart && launcher) {
        // Auto-start whenever policy permits Scout Computer access.
        if (!checkAnyComputerAccess(options.input, options.caller)) {
          const started = await launcher.ensureStarted({ wait: true, timeoutMs: 5_000 });
          if (!started.ok) {
            const retryable = started.code === "host_agent_starting" || started.code === "host_agent_unavailable";
            const next = started.code === "host_agent_starting"
              ? "Retry the call in a moment; Scout Computer is warming up."
              : started.code === "host_agent_not_installed"
                ? "Install Scout Desktop (`scout desktop install`) or set SCOUT_COMPUTER_APP_PATH."
                : undefined;
            return { status: 503, body: { error: started.code, retryable, detail: started.detail, ...(next ? { next } : {}) } };
          }
          reply = await call!("ping", {}, { timeoutMs: 3_000 });
        }
      }
      if (!reply.ok) return reply.failure ? noAnswer(reply) : { status: 503, body: { error: "host_agent_unavailable", retryable: true, detail: "Scout Computer did not answer ping." } };
      const have = new Set((reply.result?.methods ?? "").split(",").map((name) => name.trim()).filter(Boolean));
      if (methodsGeneration === probeGen) {
        methods = have;
        agentBuild = parsePingBuild(reply.result);
      }
      return have;
    };
    const promise = runProbe();
    if (!options.autoStart) {
      pendingMethodsProbe = promise;
      promise.finally(() => {
        if (pendingMethodsProbe === promise) pendingMethodsProbe = null;
      });
    }
    return promise;
  }

  const unsupported = (method: string): HostAgentComputerAnswer =>
    ({ status: 503, body: { error: "host_agent_unsupported", retryable: false, detail: `This Scout Computer predates ${method}; update it.` } });

  const leased = (have: ReadonlySet<string>) => LEASED_COMPUTER_METHODS.some((method) => have.has(method));

  async function capabilities(): Promise<HostAgentComputerAnswer> {
    const have = await agentMethods({ autoStart: false });
    if (!(have instanceof Set)) {
      const errBody = (have as HostAgentComputerAnswer).body as HostAgentComputerError;
      const reason = launcher?.state === "starting"
        ? "host_agent_starting"
        : launcher?.state === "not_installed"
          ? "host_agent_not_installed"
          : (typeof errBody.error === "string" ? errBody.error : "host_agent_unavailable");
      const detail = launcher?.state === "not_installed" && launcher.lastError
        ? launcher.lastError
        : (typeof errBody.detail === "string" ? errBody.detail : "Scout Computer is not reachable.");
      return { status: 200, body: { reachable: false, leased: false, methods: [], reason, detail } };
    }
    const known = new Set<string>(["drive.begin", "drive.status", "drive.touch", "drive.release"]);
    for (const operation of Object.values(ALL_OPERATIONS)) for (const method of operation.methods) known.add(method);
    return {
      status: 200,
      body: {
        reachable: true,
        leased: leased(have),
        methods: [...known].filter((method) => have.has(method)).sort(),
        ...(agentBuild ? { agentBuild } : {}),
      },
    };
  }

  /** The drive routes need the leased form of `drive.*`, which only a leased agent has. */
  async function leasedAgent(method: string, options: { autoStart?: boolean; input?: Fields; caller?: HostAgentComputerCaller } = {}): Promise<HostAgentComputerAnswer | null> {
    const have = await agentMethods(options);
    if (!(have instanceof Set)) return have as HostAgentComputerAnswer;
    return have.has(method) && leased(have) ? null : unsupported(`leased ${method}`);
  }

  async function driveBegin(input: Fields, caller?: HostAgentComputerCaller): Promise<HostAgentComputerAnswer> {
    const params: Record<string, string> = {};
    put(params, "task", text(input, "task", { max: HOST_AGENT_COMPUTER_LIMITS.taskCharacters, required: true })?.trim());
    if (!params.task) throw new InvalidInput("task is required.");
    params.agent = (caller?.identityVerified && caller.agent?.trim())
      ? caller.agent.trim()
      : (text(input, "agent", { max: 128 })?.trim() || caller?.agent?.trim() || "scout");
    put(params, "mode", choice(input, "mode", ["background", "attention"]));
    put(params, "sessionId", text(input, "sessionId"));
    put(params, "project", text(input, "project", { max: 512 }));
    put(params, "watchBundleId", text(input, "watchBundleId", { pattern: BUNDLE_ID }));
    const targets = list(input, "targets", HOST_AGENT_COMPUTER_LIMITS.targets);
    if (!targets?.length) throw new InvalidInput("targets is required: bundle ids, agent-screen, or any-app.");
    for (const target of targets) {
      if (target !== "agent-screen" && target !== "any-app" && !(BUNDLE_ID.test(target) && target.includes("."))) {
        throw new InvalidInput("each target must be a bundle id such as com.apple.Safari, agent-screen, or any-app.");
      }
    }
    params.targets = targets.join(",");
    const tiers = list(input, "tiers", 2);
    if (!tiers?.length || tiers.some((tier) => tier !== "read" && tier !== "act")) throw new InvalidInput("tiers is required: read, act, or both.");
    params.tiers = tiers.join(",");
    params.screen = choice(input, "screen", ["agent", "live"]) ?? "agent";
    // Joining another agent's screen: the screen and the role, both or neither.
    const joinScreen = text(input, "joinScreen", { pattern: SCREEN_ID });
    const joinRole = choice(input, "joinRole", JOIN_ROLES);
    if ((joinScreen === undefined) !== (joinRole === undefined)) throw new InvalidInput("joinScreen and joinRole must be given together.");
    if (joinScreen && joinRole) {
      // The agent's own rules, checked here first. The joiner's lease names the screen, with the tier its
      // role needs: act to act, and read or act to watch (act covers read).
      if (!targets.includes("agent-screen") || !(tiers.includes("act") || (joinRole === "watch" && tiers.includes("read")))) {
        throw new InvalidInput(`a ${joinRole} join needs agent-screen in targets and ${joinRole === "act" ? "act" : "read or act"} in tiers.`);
      }
      // The operator is told a joiner acts only in apps the run names, so a join names its apps.
      if (targets.includes("any-app")) {
        throw new InvalidInput("a join cannot have any-app in targets: a joiner acts only in apps the run names. Name each app by bundle id.");
      }
      params.joinScreen = joinScreen;
      params.joinRole = joinRole;
    }

    const missing = await leasedAgent("drive.begin", { autoStart: true, input, caller });
    if (missing) return missing;
    if (joinScreen) {
      // An agent without shared screens would begin an ordinary lease and ignore the join.
      const have = await agentMethods();
      if (!(have instanceof Set)) return have as HostAgentComputerAnswer;
      if (!have.has(SHARED_SCREEN_METHOD)) return unsupported("joining an agent screen");
    }
    const reply = await call!("drive.begin", params, { timeoutMs: 10_000 });
    if (!reply.ok) return refused(reply);
    const result = reply.result ?? {};
    let lease: Record<string, unknown> | null = null;
    try { lease = leaseSummary(JSON.parse(result.lease ?? "null")); } catch { lease = null; }
    const leaseId = typeof lease?.leaseId === "string" ? lease.leaseId : undefined;
    const secret = result.leaseSecret;
    const consent = result.consent === "pending" || result.consent === "active" ? result.consent : undefined;
    if (!leaseId || !secret || !consent) {
      // Without all three the lease could never act through the runtime.
      if (leaseId) await call!("drive.release", { leaseId, outcome: "cancelled", ...(secret ? { leaseSecret: secret } : {}) }, { timeoutMs: 5_000 });
      return { status: 502, body: { error: "host_agent_error", detail: "Scout Computer began a lease without a lease id, a secret or a consent state; the lease was released." } };
    }
    // Issued once, here. Only its hash is kept.
    const driveToken = randomBytes(32).toString("base64url");
    const boundScreen = params.screen === "live" ? "live" : "agent";
    held.set(leaseId, { secret, tokenHash: hashToken(driveToken), screen: boundScreen, agent: params.agent, begunAt: Date.now(), pendingAtBegin: consent === "pending" });
    // Tiers authorize scope, not a specific macOS permission. Even active reads may need no pixels.
    return {
      status: 200,
      body: scrubbed({
        leaseId,
        driveToken,
        consent,
        targets: csv(result.targets),
        tiers: csv(result.tiers),
        screen: capped(result.screen, 16) ?? params.screen,
        ...(capped(result.status, 64) ? { status: capped(result.status, 64) } : {}),
        // Set by the agent once a join is accepted; a pending lease gets them later, in drive status.
        ...(consent === "active" ? joined(result) : {}),
        lease,
      }),
    };
  }

  async function driveStatus(): Promise<HostAgentComputerAnswer> {
    const missing = await leasedAgent("drive.status");
    if (missing) return missing;
    const reply = await call!("drive.status", {}, { timeoutMs: 5_000 });
    if (!reply.ok) return refused(reply);
    const field = parsed(reply.result ?? {}, "snapshot");
    const snapshot = field.value && typeof field.value === "object" && !Array.isArray(field.value) ? field.value as Fields : null;
    if (!snapshot) return { status: 502, body: { error: "host_agent_error", detail: "Scout Computer sent an unreadable drive status." } };
    // Every row is read before the list is cut, so a lease that matters is never cut unseen.
    const rows: Array<{ leaseId: string; lease: Record<string, unknown>; rank: number }> = [];
    for (const value of Array.isArray(snapshot.leases) ? snapshot.leases : []) {
      const lease = leaseSummary(value);
      if (!lease) continue;
      const leaseId = lease.leaseId as string;
      const reading = readComputerLease(lease);
      // An ended lease can never act again.
      if (reading.state === "ended") rememberEnding(leaseId, reading.ending);
      rows.push({ leaseId, lease, rank: reading.state !== "ended" ? 0 : endings.has(leaseId) ? 1 : 2 });
    }
    // The host sorts by activity, so many ended leases can sit ahead of a quiet live one. When the
    // list must be cut, leases that have not ended stay first, then the ones this runtime began.
    const limit = HOST_AGENT_COMPUTER_LIMITS.leases;
    const kept = rows.length <= limit ? rows : [...rows].sort((a, b) => a.rank - b.rank).slice(0, limit);
    const listed = new Set(kept);
    const leases = rows.filter((row) => listed.has(row)).map(({ leaseId, lease }) => ({ ...lease, held: secrets.has(leaseId) }));
    const omitted = rows.length - leases.length;
    // Leases begun here that ended and that the host no longer lists, so a late reader still gets the reason.
    const shown = new Set(kept.map((row) => row.leaseId));
    const recentlyEnded = [...endings].filter(([leaseId]) => !shown.has(leaseId)).map(([leaseId, { ending }]) => ({ leaseId, ...ending }));
    const liveScreenField = parsed(reply.result ?? {}, "liveScreen");
    const rawLiveScreen = liveScreenField.value && typeof liveScreenField.value === "object" && !Array.isArray(liveScreenField.value)
      ? liveScreenField.value as Fields
      : null;
    const liveScreen = rawLiveScreen && rawLiveScreen.active === true && typeof rawLiveScreen.screenId === "string"
      ? {
          active: true,
          screenId: capped(rawLiveScreen.screenId, 128),
          ...(typeof rawLiveScreen.agent === "string" ? { agent: capped(rawLiveScreen.agent, 128) } : {}),
          ...(typeof rawLiveScreen.displayId === "number" ? { displayId: rawLiveScreen.displayId } : {}),
          ...(typeof rawLiveScreen.width === "number" ? { width: rawLiveScreen.width } : {}),
          ...(typeof rawLiveScreen.height === "number" ? { height: rawLiveScreen.height } : {}),
          ...(typeof rawLiveScreen.originX === "number" ? { originX: rawLiveScreen.originX } : {}),
          ...(typeof rawLiveScreen.originY === "number" ? { originY: rawLiveScreen.originY } : {}),
          ...(typeof rawLiveScreen.pip === "boolean" ? { pip: rawLiveScreen.pip } : {}),
          videoAvailable: typeof rawLiveScreen.videoPort === "number"
            && rawLiveScreen.videoPort > 0
            && typeof rawLiveScreen.videoToken === "string"
            && rawLiveScreen.videoToken.length > 0,
        }
      : null;
    return {
      status: 200,
      body: scrubbed({
        connected: true,
        state: capped(snapshot.state, 64) ?? "idle",
        leases,
        ...(omitted > 0 ? { incomplete: true, omitted } : {}),
        ...(recentlyEnded.length ? { recentlyEnded } : {}),
        ...(liveScreen ? { liveScreen } : {}),
      }),
    };
  }

  async function driveTouch(input: Fields): Promise<HostAgentComputerAnswer> {
    const leaseId = text(input, "leaseId", { pattern: LEASE_ID, required: true })!;
    const raw = input.note;
    if (typeof raw !== "string" || raw.length > 4_000) throw new InvalidInput("note must be a string of at most 4000 characters.");
    const note = normalizeDriveNoteLine(raw);
    if (!note.line) throw new InvalidInput("note must not be empty.");
    const unlocked = unlock(leaseId, input);
    if (!("secret" in unlocked)) return unlocked;
    const secret = unlocked.secret;
    const missing = await leasedAgent("drive.touch");
    if (missing) return missing;
    const reply = await call!("drive.touch", { leaseId, leaseSecret: secret, watchActivity: note.line }, { timeoutMs: 5_000 });
    if (!reply.ok) return refused(reply, leaseId);
    return { status: 200, body: scrubbed({ leaseId, status: capped(reply.result?.status, 64) ?? "", line: note.line, truncated: note.truncated }) };
  }

  async function driveRelease(input: Fields): Promise<HostAgentComputerAnswer> {
    const leaseId = text(input, "leaseId", { pattern: LEASE_ID, required: true })!;
    const params: Record<string, string> = { leaseId };
    put(params, "outcome", choice(input, "outcome", ["done", "failed", "cancelled"]));
    put(params, "summary", text(input, "summary", { max: HOST_AGENT_COMPUTER_LIMITS.taskCharacters }));
    const unlocked = unlock(leaseId, input);
    if (!("secret" in unlocked)) return unlocked;
    const secret = unlocked.secret;
    const missing = await leasedAgent("drive.release");
    if (missing) return missing;
    const reply = await call!("drive.release", { ...params, leaseSecret: secret }, { timeoutMs: 10_000 });
    if (!reply.ok) return refused(reply, leaseId);
    const body = scrubbed({ leaseId, status: capped(reply.result?.status, 64) ?? "released" });
    secrets.delete(leaseId);
    return { status: 200, body };
  }

  async function operate(operation: Operation, input: Fields, caller?: HostAgentComputerCaller): Promise<HostAgentComputerAnswer> {
    const leaseId = operation.lease === "required" ? text(input, "leaseId", { pattern: LEASE_ID, required: true })! : undefined;
    // The token is checked before anything else is read and before the agent is asked anything.
    const unlocked = leaseId ? unlock(leaseId, input) : undefined;
    if (unlocked && !("secret" in unlocked)) return unlocked;
    const entry = leaseId ? held.get(leaseId) : undefined;
    const params = operation.params(input, context);
    const have = await agentMethods({ autoStart: operation.lease !== "required", input, caller });
    if (!(have instanceof Set)) return have as HostAgentComputerAnswer;
    const method = operation.methods.find((name) => have.has(name));
    if (!method || !(operation.standalone || leased(have))) return unsupported(operation.methods[0]!);
    const needed = operation.needs?.(params);
    if (needed && !have.has(needed)) return unsupported(needed);
    if (leaseId && unlocked && "secret" in unlocked) {
      params.leaseId = leaseId;
      params.leaseSecret = unlocked.secret;
    }
    const reply = await call!(method, params, { timeoutMs: operation.timeoutMs ?? 10_000 });
    if (!reply.ok) {
      if (leaseId && held.get(leaseId) !== entry) return refused(reply);
      if (method === "screen.status") return refused(reply, leaseId);
      const fallback = leaseId && have.has("permissions.snapshot") ? legacyPermission(method) : undefined;
      return refused(reply, leaseId, leaseId ? "leased" : "link", fallback);
    }
    try {
      return { status: 200, body: scrubbed({ ...operation.result(reply.result ?? {}), ...(params.leaseId ? { leaseId: params.leaseId } : {}) }) };
    } catch (error) {
      if (!(error instanceof UnreadableResult)) throw error;
      return { status: 502, body: { error: "host_agent_error", detail: `Scout Computer sent an unreadable ${error.message} for ${method}.` } };
    }
  }

  function parseEnvBoundInt(name: string, fallback: number, min: number, max: number): number {
    const raw = process.env[name];
    if (!raw || !raw.trim()) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  const browserLeaseIdleMs = deps.browserLease?.idleMs
    ?? parseEnvBoundInt("SCOUT_BROWSER_SUPERVISION_IDLE_MS", BROWSER_LEASE_DEFAULTS.idleMs, 5_000, 600_000);
  const browserLeaseMaxMs = deps.browserLease?.maxMs
    ?? parseEnvBoundInt("SCOUT_BROWSER_SUPERVISION_MAX_MS", BROWSER_LEASE_DEFAULTS.maxMs, 30_000, 3_600_000);
  const browserLeaseMaxConcurrent = deps.browserLease?.maxConcurrent
    ?? parseEnvBoundInt("SCOUT_BROWSER_SUPERVISION_MAX_CONCURRENT", BROWSER_LEASE_DEFAULTS.maxConcurrent, 1, 16);
  const browserLeaseNow = deps.browserLease?.now ?? (() => Date.now());

  type BrowserLeaseBounds = { x: number; y: number; width: number; height: number };
  type HeldBrowserLease = {
    key: string;
    driverId: string;
    profile: string;
    leaseId: string;
    screenId?: string;
    pip: boolean;
    windowBounds?: BrowserLeaseBounds;
    acquiredAt: number;
    lastActivityAt: number;
    maxExpiresAt: number;
    timer?: ReturnType<typeof setTimeout>;
  };

  const browserLeases = new Map<string, HeldBrowserLease>();
  const browserLeaseAcquires = new Map<string, Promise<HostAgentComputerAnswer>>();
  type EndedBrowserLease = Extract<ReturnType<typeof readComputerLease>, { state: "ended" }>;
  const pendingBrowserLeaseEndings = new Map<string, { leaseId: string; ended: EndedBrowserLease }>();

  function clearBrowserLeasesLocal(): void {
    for (const entry of browserLeases.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    browserLeases.clear();
    pendingBrowserLeaseEndings.clear();
  }

  function browserLeaseKey(input: Fields): { key: string; driverId: string; profile: string } {
    const rawDriver = text(input, "driverId", { max: 128 }) ?? "scout-cli";
    const rawProfile = text(input, "profile", { max: 128 }) ?? "default";
    const driverId = rawDriver.trim() || "scout-cli";
    const profile = rawProfile.trim() || "default";
    return { key: `${driverId}::${profile}`, driverId, profile };
  }

  function parseScreenBounds(raw: Record<string, string> | undefined): BrowserLeaseBounds | undefined {
    if (!raw) return undefined;
    const x = Number(raw.originX);
    const y = Number(raw.originY);
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return undefined;
    }
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }

  function browserLeasePayload(entry: HeldBrowserLease, reused: boolean): Record<string, unknown> {
    return {
      ok: true,
      reused,
      key: entry.key,
      driverId: entry.driverId,
      profile: entry.profile,
      leaseId: entry.leaseId,
      ...(entry.screenId ? { screenId: entry.screenId } : {}),
      pip: entry.pip,
      ...(entry.windowBounds ? { windowBounds: entry.windowBounds } : {}),
      acquiredAt: entry.acquiredAt,
      lastActivityAt: entry.lastActivityAt,
      expiresAt: entry.maxExpiresAt,
      idleExpiresAt: Math.min(entry.maxExpiresAt, entry.lastActivityAt + browserLeaseIdleMs),
      limits: {
        idleMs: browserLeaseIdleMs,
        maxMs: browserLeaseMaxMs,
        maxConcurrent: browserLeaseMaxConcurrent,
      },
    };
  }

  async function teardownBrowserLease(
    entry: HeldBrowserLease,
    outcome: "done" | "failed" | "cancelled",
    summary: string,
  ): Promise<void> {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (browserLeases.get(entry.key) === entry) {
      browserLeases.delete(entry.key);
    }
    const heldEntry = held.get(entry.leaseId);
    if (!heldEntry) return;
    if (entry.screenId) {
      await call!("screen.close", {
        leaseId: entry.leaseId,
        leaseSecret: heldEntry.secret,
        screenId: entry.screenId,
      }, { timeoutMs: 5_000 }).catch(() => {});
    }
    await call!("drive.release", {
      leaseId: entry.leaseId,
      leaseSecret: heldEntry.secret,
      outcome,
      summary,
    }, { timeoutMs: 5_000 }).catch(() => {});
    secrets.delete(entry.leaseId);
  }

  const REACQUIRABLE_BROWSER_END_REASONS = new Set([
    "idle", "max_duration", "disconnected", "agent_restart", "presence_unavailable",
  ]);

  function isOperatorBrowserLeaseEnding(ended: EndedBrowserLease | undefined): ended is EndedBrowserLease {
    return Boolean(ended && (!ended.ending.endReason || !REACQUIRABLE_BROWSER_END_REASONS.has(ended.ending.endReason)));
  }

  function recordPendingBrowserLeaseEnding(key: string, leaseId: string, ended: EndedBrowserLease | undefined): void {
    if (!isOperatorBrowserLeaseEnding(ended)) return;
    pendingBrowserLeaseEndings.delete(key);
    pendingBrowserLeaseEndings.set(key, { leaseId, ended });
    if (pendingBrowserLeaseEndings.size > ENDINGS_KEPT) {
      pendingBrowserLeaseEndings.delete(pendingBrowserLeaseEndings.keys().next().value!);
    }
  }

  function browserLeaseEndedAnswer(leaseId: string, ended: EndedBrowserLease): HostAgentComputerAnswer {
    return {
      status: 403,
      body: scrubbed({
        error: ended.code,
        retryable: false,
        leaseId,
        consent: "ended",
        detail: ended.detail,
        next: ended.next,
        ended: ended.ending,
      }),
    };
  }

  onRememberEnding = (leaseId, ending) => {
    for (const entry of browserLeases.values()) {
      if (entry.leaseId === leaseId) {
        recordPendingBrowserLeaseEnding(entry.key, leaseId, describeComputerLeaseEnding(ending));
        break;
      }
    }
  };

  function endedFromTouchError(error?: string): EndedBrowserLease | undefined {
    if (!error) return undefined;
    const code = BRACKET_CODE.exec(error)?.[1];
    const detail = error.replace(BRACKET_CODE, "").trim().slice(0, HOST_AGENT_COMPUTER_LIMITS.resultString);
    if (code === "lease_stopped") return describeComputerLeaseEnding({ endReason: "operator_stop" });
    if (code === "lease_refused") return describeComputerLeaseEnding({ endReason: "consent_refused" });
    if (code && (code === "lease_ended" || code === "lease_unknown" || LEASE_OVER_CODES.has(code))) {
      return describeComputerLeaseEnding({ status: "ended", ...(detail ? { summary: detail } : {}) });
    }
    return undefined;
  }

  async function readEndedBrowserLease(
    leaseId: string,
    options?: { touchError?: string; treatUnlistedAsEnded?: boolean },
  ): Promise<EndedBrowserLease | undefined> {
    let statusListed = false;
    let listedMatch = false;
    const statusReply = await call!("drive.status", {}, { timeoutMs: 5_000 }).catch(() => null);
    if (statusReply?.ok) {
      const field = parsed(statusReply.result ?? {}, "snapshot");
      const snapshot = field.value && typeof field.value === "object" && !Array.isArray(field.value)
        ? field.value as Fields
        : null;
      if (snapshot && Array.isArray(snapshot.leases)) {
        statusListed = true;
        const list = snapshot.leases.map(leaseSummary).filter(Boolean);
        const match = list.find((item) => item?.leaseId === leaseId);
        if (match) {
          listedMatch = true;
          const reading = readComputerLease(match);
          if (reading.state === "ended") {
            rememberEnding(leaseId, reading.ending);
            return reading;
          }
          if (reading.state === "live" || reading.state === "pending") return undefined;
        }
      }
    }
    const remembered = endings.get(leaseId);
    if (remembered) return describeComputerLeaseEnding(remembered.ending);
    const fromTouch = endedFromTouchError(options?.touchError);
    if (fromTouch) {
      rememberEnding(leaseId, fromTouch.ending);
      return fromTouch;
    }
    if (options?.treatUnlistedAsEnded && statusListed && !listedMatch) {
      const unknown = describeComputerLeaseEnding({
        status: "ended",
        summary: "The browser session ended and Scout Computer no longer lists why.",
      });
      rememberEnding(leaseId, unknown.ending);
      return unknown;
    }
    return undefined;
  }

  function browserLeasePausedAnswer(entry: HeldBrowserLease): HostAgentComputerAnswer {
    return {
      status: 409,
      body: scrubbed({
        error: "screen_paused",
        retryable: true,
        leaseId: entry.leaseId,
        ...(entry.screenId ? { screenId: entry.screenId } : {}),
        detail: "The operator paused the agent screen.",
        next: "Wait for the operator to hand the screen back before acting again.",
      }),
    };
  }

  /**
   * The operator has the screen while it is paused: they took control of it, or
   * stopped the agent to look. The agent cannot act then, so its silence does
   * not mean the browser is done. An agent that cannot say is not paused.
   */
  async function operatorHasBrowserScreen(entry: HeldBrowserLease): Promise<boolean> {
    const heldEntry = held.get(entry.leaseId);
    if (!heldEntry || !entry.screenId) return false;
    const remaining = entry.maxExpiresAt - browserLeaseNow();
    if (remaining <= 0) return false;
    const reply = await call!("screen.status", {
      leaseId: entry.leaseId,
      leaseSecret: heldEntry.secret,
      screenId: entry.screenId,
    }, { timeoutMs: Math.min(3_000, remaining) }).catch(() => null);
    return reply?.ok === true && reply.result?.paused === "true";
  }

  /** Close an expired lease, unless it is only idle and the operator has its screen. The maximum always holds. */
  async function expireBrowserLease(entry: HeldBrowserLease): Promise<void> {
    if (browserLeases.get(entry.key) !== entry) return;
    const idleSince = entry.lastActivityAt;
    const at = browserLeaseNow();
    if (at < entry.maxExpiresAt) {
      if (at - idleSince < browserLeaseIdleMs) {
        scheduleBrowserLeaseTimer(entry);
        return;
      }
      const operatorHasIt = await operatorHasBrowserScreen(entry);
      // The lease may have ended, been used or hit its limit while we asked.
      if (browserLeases.get(entry.key) !== entry) return;
      const checkedAt = browserLeaseNow();
      if (checkedAt < entry.maxExpiresAt && entry.lastActivityAt !== idleSince) return;
      if (checkedAt < entry.maxExpiresAt && operatorHasIt) {
        // Handing back starts a fresh idle window, so the agent has time to resume.
        entry.lastActivityAt = checkedAt;
        scheduleBrowserLeaseTimer(entry);
        return;
      }
    }
    const ended = await readEndedBrowserLease(entry.leaseId, { treatUnlistedAsEnded: true });
    if (browserLeases.get(entry.key) !== entry) return;
    if (browserLeaseNow() < entry.maxExpiresAt && entry.lastActivityAt !== idleSince) return;
    if (isOperatorBrowserLeaseEnding(ended)) {
      recordPendingBrowserLeaseEnding(entry.key, entry.leaseId, ended);
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      browserLeases.delete(entry.key);
      secrets.delete(entry.leaseId);
      return;
    }
    await teardownBrowserLease(entry, "done", browserLeaseNow() >= entry.maxExpiresAt ? "max_ttl_reached" : "idle_timeout");
  }

  function scheduleBrowserLeaseTimer(entry: HeldBrowserLease): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const at = browserLeaseNow();
    const idleAt = entry.lastActivityAt + browserLeaseIdleMs;
    const deadline = Math.min(entry.maxExpiresAt, idleAt);
    const delay = Math.max(10, deadline - at);
    const timer = setTimeout(() => {
      if (browserLeases.get(entry.key) !== entry) return;
      void expireBrowserLease(entry);
    }, delay);
    timer.unref?.();
    entry.timer = timer;
  }

  async function sweepBrowserLeases(): Promise<void> {
    const at = browserLeaseNow();
    const expired: HeldBrowserLease[] = [];
    for (const entry of browserLeases.values()) {
      if (!held.has(entry.leaseId)) {
        const remembered = endings.get(entry.leaseId);
        if (remembered) recordPendingBrowserLeaseEnding(entry.key, entry.leaseId, describeComputerLeaseEnding(remembered.ending));
        if (entry.timer) clearTimeout(entry.timer);
        browserLeases.delete(entry.key);
        continue;
      }
      if (at >= entry.maxExpiresAt || at - entry.lastActivityAt >= browserLeaseIdleMs) expired.push(entry);
    }
    for (const entry of expired) await expireBrowserLease(entry);
  }

  async function reconcileBrowserLeasesWithAgent(): Promise<void> {
    if (browserLeases.size === 0) return;
    const reply = await call!("drive.status", {}, { timeoutMs: 3_000 }).catch(() => null);
    if (!reply?.ok) return;
    const field = parsed(reply.result ?? {}, "snapshot");
    const snapshot = field.value && typeof field.value === "object" && !Array.isArray(field.value)
      ? field.value as Fields
      : null;
    if (!snapshot || !Array.isArray(snapshot.leases)) return;
    const liveIds = new Set<string>();
    const leasesById = new Map<string, Record<string, unknown>>();
    for (const raw of snapshot.leases) {
      const lease = leaseSummary(raw);
      if (lease && typeof lease.leaseId === "string") {
        leasesById.set(lease.leaseId, lease);
        if (lease.status === "driving" || lease.status === "pending") {
          liveIds.add(lease.leaseId);
        }
      }
    }
    for (const entry of [...browserLeases.values()]) {
      if (!liveIds.has(entry.leaseId)) {
        const match = leasesById.get(entry.leaseId);
        const reading = match ? readComputerLease(match) : undefined;
        if (reading?.state === "ended") {
          rememberEnding(entry.leaseId, reading.ending);
          recordPendingBrowserLeaseEnding(entry.key, entry.leaseId, reading);
        } else {
          const remembered = endings.get(entry.leaseId);
          const fallback = remembered
            ? describeComputerLeaseEnding(remembered.ending)
            : describeComputerLeaseEnding({
                status: "ended",
                summary: "The browser session ended and Scout Computer no longer lists why.",
              });
          recordPendingBrowserLeaseEnding(entry.key, entry.leaseId, fallback);
        }
        if (entry.timer) clearTimeout(entry.timer);
        browserLeases.delete(entry.key);
        secrets.delete(entry.leaseId);
      }
    }
  }

  async function browserLeaseStatus(): Promise<HostAgentComputerAnswer> {
    await sweepBrowserLeases();
    const leases = [...browserLeases.values()].map((entry) => ({
      key: entry.key,
      driverId: entry.driverId,
      profile: entry.profile,
      leaseId: entry.leaseId,
      ...(entry.screenId ? { screenId: entry.screenId } : {}),
      pip: entry.pip,
      ...(entry.windowBounds ? { windowBounds: entry.windowBounds } : {}),
      acquiredAt: entry.acquiredAt,
      lastActivityAt: entry.lastActivityAt,
      expiresAt: entry.maxExpiresAt,
      idleExpiresAt: Math.min(entry.maxExpiresAt, entry.lastActivityAt + browserLeaseIdleMs),
    }));
    return {
      status: 200,
      body: scrubbed({
        leases,
        activeCount: leases.length,
        limits: {
          idleMs: browserLeaseIdleMs,
          maxMs: browserLeaseMaxMs,
          maxConcurrent: browserLeaseMaxConcurrent,
        },
      }),
    };
  }

  async function browserLeaseAcquire(
    input: Fields,
    caller?: HostAgentComputerCaller,
  ): Promise<HostAgentComputerAnswer> {
    const { key, driverId, profile } = browserLeaseKey(input);
    const rawNote = typeof input.note === "string" && input.note.trim() ? input.note : "Browser session";
    const note = normalizeDriveNoteLine(rawNote);
    const noteLine = note.line || "Browser session";
    const pip = input.pip === false ? false : true;
    const targetBundleId = text(input, "targetBundleId", { max: 255 });
    const rawConsentWait = input.consentWaitMs;
    const consentWaitMs = typeof rawConsentWait === "number" && Number.isFinite(rawConsentWait) && rawConsentWait >= 0
      ? Math.min(Math.round(rawConsentWait), 30_000)
      : 30_000;

    const existingFlight = browserLeaseAcquires.get(key);
    if (existingFlight) {
      const prior = await existingFlight;
      if (prior.status === 200) {
        const entry = browserLeases.get(key);
        const heldEntry = entry ? held.get(entry.leaseId) : undefined;
        if (entry && heldEntry) {
          const touchReply = await call!("drive.touch", { leaseId: entry.leaseId, leaseSecret: heldEntry.secret, watchActivity: noteLine }, { timeoutMs: 5_000 }).catch(() => null);
          if (touchReply?.ok && (touchReply.result?.status ?? "driving") === "driving") {
            if (await operatorHasBrowserScreen(entry)) return browserLeasePausedAnswer(entry);
            entry.lastActivityAt = browserLeaseNow();
            scheduleBrowserLeaseTimer(entry);
            return { status: 200, body: scrubbed(browserLeasePayload(entry, true)) };
          }
          const ended = await readEndedBrowserLease(entry.leaseId, { touchError: touchReply?.error, treatUnlistedAsEnded: true });
          if (ended) {
            if (entry.timer) clearTimeout(entry.timer);
            if (browserLeases.get(key) === entry) browserLeases.delete(key);
            secrets.delete(entry.leaseId);
            pendingBrowserLeaseEndings.delete(key);
            if (isOperatorBrowserLeaseEnding(ended)) {
              return browserLeaseEndedAnswer(entry.leaseId, ended);
            }
            return browserLeaseAcquire(input, caller);
          }
          entry.lastActivityAt = browserLeaseNow();
          scheduleBrowserLeaseTimer(entry);
          return { status: 200, body: scrubbed(browserLeasePayload(entry, true)) };
        }
      }
      return prior;
    }

    const work = (async (): Promise<HostAgentComputerAnswer> => {
      await sweepBrowserLeases();

      const existing = browserLeases.get(key);
      if (existing) {
        const heldEntry = held.get(existing.leaseId);
        if (heldEntry && browserLeaseNow() < existing.maxExpiresAt) {
          const touchReply = await call!("drive.touch", {
            leaseId: existing.leaseId,
            leaseSecret: heldEntry.secret,
            watchActivity: noteLine,
          }, { timeoutMs: 5_000 });
          if (touchReply.ok && (touchReply.result?.status ?? "driving") === "driving") {
            if (await operatorHasBrowserScreen(existing)) return browserLeasePausedAnswer(existing);
            existing.lastActivityAt = browserLeaseNow();
            scheduleBrowserLeaseTimer(existing);
            return { status: 200, body: scrubbed(browserLeasePayload(existing, true)) };
          }
          // Check why the lease ended before dropping; never silently re-acquire
          // after the operator stopped, refused, or removed its allowance.
          const ended = await readEndedBrowserLease(existing.leaseId, { touchError: touchReply.error, treatUnlistedAsEnded: true });
          if (existing.timer) clearTimeout(existing.timer);
          browserLeases.delete(key);
          secrets.delete(existing.leaseId);
          pendingBrowserLeaseEndings.delete(key);
          if (isOperatorBrowserLeaseEnding(ended)) {
            return browserLeaseEndedAnswer(existing.leaseId, ended);
          }
        } else {
          const ended = await readEndedBrowserLease(existing.leaseId);
          if (isOperatorBrowserLeaseEnding(ended)) {
            if (existing.timer) clearTimeout(existing.timer);
            browserLeases.delete(key);
            secrets.delete(existing.leaseId);
            pendingBrowserLeaseEndings.delete(key);
            return browserLeaseEndedAnswer(existing.leaseId, ended);
          }
          await teardownBrowserLease(existing, "done", "max_ttl_reached");
        }
      } else {
        const pendingEnding = pendingBrowserLeaseEndings.get(key);
        if (pendingEnding) {
          pendingBrowserLeaseEndings.delete(key);
          return browserLeaseEndedAnswer(pendingEnding.leaseId, pendingEnding.ended);
        }
      }

      if (browserLeases.size >= browserLeaseMaxConcurrent) {
        await reconcileBrowserLeasesWithAgent();
      }
      if (browserLeases.size >= browserLeaseMaxConcurrent) {
        const active = [...browserLeases.values()].map((entry) => ({
          key: entry.key,
          driverId: entry.driverId,
          profile: entry.profile,
          leaseId: entry.leaseId,
          acquiredAt: entry.acquiredAt,
          expiresAt: entry.maxExpiresAt,
        }));
        return {
          status: 429,
          body: scrubbed({
            error: "browser_lease_limit",
            retryable: true,
            limit: browserLeaseMaxConcurrent,
            active,
            detail: `At parallel browser supervision lease limit (${active.length}/${browserLeaseMaxConcurrent}). Close an active browser session or raise SCOUT_BROWSER_SUPERVISION_MAX_CONCURRENT.`,
            next: "Close an open browser session with scua_browser_close(scope='browser') or `scout browser close --scope browser`.",
          }),
        };
      }

      const missing = await leasedAgent("drive.begin", { autoStart: true, input, caller });
      if (missing) return missing;

      const targets = targetBundleId ? [targetBundleId, "agent-screen"] : ["agent-screen"];
      const beginReply = await call!("drive.begin", {
        task: noteLine,
        agent: driverId,
        mode: "background",
        targets: targets.join(","),
        tiers: "read,act",
        screen: "agent",
      }, { timeoutMs: 10_000 });
      if (!beginReply.ok) return refused(beginReply);

      const beginResult = beginReply.result ?? {};
      let lease: Record<string, unknown> | null = null;
      try { lease = leaseSummary(JSON.parse(beginResult.lease ?? "null")); } catch { lease = null; }
      const leaseId = typeof lease?.leaseId === "string" ? lease.leaseId : undefined;
      const secret = beginResult.leaseSecret;
      let consent: string | undefined = beginResult.consent === "pending" || beginResult.consent === "active"
        ? beginResult.consent
        : undefined;
      if (!leaseId || !secret || !consent) {
        if (leaseId) {
          await call!("drive.release", { leaseId, outcome: "cancelled", ...(secret ? { leaseSecret: secret } : {}) }, { timeoutMs: 5_000 }).catch(() => {});
        }
        return {
          status: 502,
          body: { error: "host_agent_error", detail: "Scout Computer began a browser lease without a lease id, secret, or consent state." },
        };
      }

      const driveToken = randomBytes(32).toString("base64url");
      const acquiredAt = browserLeaseNow();
      held.set(leaseId, {
        secret,
        tokenHash: hashToken(driveToken),
        screen: "agent",
        agent: driverId,
        begunAt: acquiredAt,
        pendingAtBegin: consent === "pending",
      });

      let ending: { code: string; detail: string; next: string; ending?: ComputerLeaseEnding } | undefined;
      if (consent === "pending" && consentWaitMs > 0) {
        const deadline = Date.now() + consentWaitMs;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const statusReply = await call!("drive.status", {}, { timeoutMs: 5_000 }).catch(() => null);
          if (!statusReply?.ok) continue;
          const field = parsed(statusReply.result ?? {}, "snapshot");
          const snapshot = field.value && typeof field.value === "object" && !Array.isArray(field.value)
            ? field.value as Fields
            : null;
          const list = Array.isArray(snapshot?.leases) ? snapshot.leases.map(leaseSummary).filter(Boolean) : [];
          const match = list.find((item) => item?.leaseId === leaseId);
          const reading = match ? readComputerLease(match) : undefined;
          if (reading?.state === "pending") continue;
          if (reading?.state === "live") {
            consent = "active";
            break;
          }
          // Refused, stopped, expired, gone or not understood: none of them is a yes.
          consent = "ended";
          ending = reading?.state === "ended"
            ? reading
            : { code: "lease_ended", detail: reading?.detail ?? "The request ended and the host no longer lists it, so its answer is not known.", next: "Check with the operator before asking again." };
          break;
        }
      }

      if (consent !== "active") {
        const refusedByOperator = ending !== undefined && ending.code !== "lease_ended";
        // Release an unanswered lease so it never sits orphaned on the host.
        await call!("drive.release", {
          leaseId,
          leaseSecret: secret,
          outcome: "cancelled",
          summary: refusedByOperator ? "consent_denied" : ending ? "consent_ended" : "consent_timeout",
        }, { timeoutMs: 5_000 }).catch(() => {});
        secrets.delete(leaseId);
        return {
          status: 403,
          body: scrubbed({
            error: refusedByOperator ? "consent_denied" : ending ? ending.code : "consent_pending",
            retryable: false,
            leaseId,
            consent: refusedByOperator ? "denied" : consent,
            detail: ending?.detail ?? "The operator did not answer the request for an agent screen in time, and it was withdrawn.",
            next: ending?.next ?? "Tell the operator the work is waiting on their answer.",
            ...(ending?.ending ? { ended: ending.ending } : {}),
          }),
        };
      }

      const openReply = await call!("screen.open", {
        leaseId,
        leaseSecret: secret,
        pip: pip ? "on" : "off",
      }, { timeoutMs: 15_000 });
      if (!openReply.ok) {
        // Roll back the begun lease immediately so a failed screen.open never leaks a zombie lease.
        await call!("drive.release", {
          leaseId,
          leaseSecret: secret,
          outcome: "failed",
          summary: "screen_open_failed",
        }, { timeoutMs: 5_000 }).catch(() => {});
        secrets.delete(leaseId);
        return refused(openReply, leaseId, "link");
      }

      const openResult = openReply.result ?? {};
      const screenId = typeof openResult.screenId === "string" && SCREEN_ID.test(openResult.screenId)
        ? openResult.screenId
        : undefined;
      const windowBounds = parseScreenBounds(openResult);
      const nowAt = browserLeaseNow();
      const entry: HeldBrowserLease = {
        key,
        driverId,
        profile,
        leaseId,
        screenId,
        pip,
        windowBounds,
        acquiredAt: nowAt,
        lastActivityAt: nowAt,
        maxExpiresAt: nowAt + browserLeaseMaxMs,
      };
      browserLeases.set(key, entry);
      scheduleBrowserLeaseTimer(entry);
      return { status: 200, body: scrubbed(browserLeasePayload(entry, false)) };
    })();

    browserLeaseAcquires.set(key, work);
    try {
      return await work;
    } finally {
      if (browserLeaseAcquires.get(key) === work) browserLeaseAcquires.delete(key);
    }
  }

  async function browserLeaseNote(input: Fields): Promise<HostAgentComputerAnswer> {
    await sweepBrowserLeases();
    const { key } = browserLeaseKey(input);
    const rawNote = input.note;
    if (typeof rawNote !== "string" || rawNote.length > 4_000) {
      throw new InvalidInput("note must be a string of at most 4000 characters.");
    }
    const note = normalizeDriveNoteLine(rawNote);
    if (!note.line) throw new InvalidInput("note must not be empty.");
    const entry = browserLeases.get(key);
    if (!entry) return { status: 200, body: { ok: true, active: false, key } };
    const heldEntry = held.get(entry.leaseId);
    if (!heldEntry) {
      const remembered = endings.get(entry.leaseId);
      if (remembered) recordPendingBrowserLeaseEnding(key, entry.leaseId, describeComputerLeaseEnding(remembered.ending));
      if (entry.timer) clearTimeout(entry.timer);
      browserLeases.delete(key);
      return { status: 200, body: { ok: true, active: false, key } };
    }
    const reply = await call!("drive.touch", {
      leaseId: entry.leaseId,
      leaseSecret: heldEntry.secret,
      watchActivity: note.line,
    }, { timeoutMs: 5_000 });
    if (!reply.ok) {
      const ended = await readEndedBrowserLease(entry.leaseId, { touchError: reply.error, treatUnlistedAsEnded: true });
      const answer = await refused(reply, entry.leaseId);
      if (browserLeases.get(key) === entry) {
        recordPendingBrowserLeaseEnding(key, entry.leaseId, ended);
        if (entry.timer) clearTimeout(entry.timer);
        browserLeases.delete(key);
      }
      return answer;
    }
    entry.lastActivityAt = browserLeaseNow();
    scheduleBrowserLeaseTimer(entry);
    return {
      status: 200,
      body: scrubbed({
        ok: true,
        active: true,
        key,
        leaseId: entry.leaseId,
        line: note.line,
        truncated: note.truncated,
        expiresAt: entry.maxExpiresAt,
        idleExpiresAt: Math.min(entry.maxExpiresAt, entry.lastActivityAt + browserLeaseIdleMs),
      }),
    };
  }

  async function browserLeaseRelease(input: Fields): Promise<HostAgentComputerAnswer> {
    await sweepBrowserLeases();
    const { key } = browserLeaseKey(input);
    pendingBrowserLeaseEndings.delete(key);
    const outcome = choice(input, "outcome", ["done", "failed", "cancelled"]) ?? "done";
    const summary = text(input, "summary", { max: HOST_AGENT_COMPUTER_LIMITS.taskCharacters }) ?? "browser_closed";
    const entry = browserLeases.get(key);
    if (!entry) return { status: 200, body: { ok: true, released: false, key } };
    const leaseId = entry.leaseId;
    await teardownBrowserLease(entry, outcome, summary);
    return { status: 200, body: scrubbed({ ok: true, released: true, key, leaseId, status: "released" }) };
  }

  /** "POST /v1/host-agent/computer/click" to "POST /click". */
  const local = (route: string) => route.replace(` ${HOST_AGENT_COMPUTER_PREFIX}/`, " /");

  return {
    computerPolicy: deps.policy,
    heldLeaseIds: () => [...secrets.keys()],
    bodyLimit(route) {
      const key = local(route);
      if (key === "POST /start") return HOST_AGENT_COMPUTER_LIMITS.bodyBytes;
      if ((DRIVE_ROUTES as readonly string[]).includes(key)) return HOST_AGENT_COMPUTER_LIMITS.bodyBytes;
      const operation = ALL_OPERATIONS[key];
      return operation ? operation.bodyBytes ?? HOST_AGENT_COMPUTER_LIMITS.bodyBytes : undefined;
    },
    async handle(route, input, caller) {
      const key = local(route);
      try {
        const inputFields = input && typeof input === "object" && !Array.isArray(input) ? input as Fields : undefined;
        if (key === "POST /start") {
          const wait = inputFields?.wait === undefined ? true : Boolean(inputFields.wait);
          const rawTimeout = inputFields?.timeoutMs;
          const timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
            ? Math.min(Math.round(rawTimeout), 30_000)
            : undefined;
          return await ensureAgentStarted({ wait, timeoutMs }, inputFields, caller);
        }
        const required = capabilityForRoute(key, inputFields);
        const denied = required === "any"
          ? checkAnyComputerAccess(inputFields, caller)
          : checkPolicy(required, inputFields, caller);
        if (denied) return denied;
        if (key === "GET /capabilities") return await capabilities();
        if (key === "GET /drive/status") return await driveStatus();
        if (key === "GET /browser-lease/status") return await browserLeaseStatus();
        const operation = ALL_OPERATIONS[key];
        if (!operation && !(DRIVE_ROUTES as readonly string[]).includes(key)) return { status: 404, body: { error: "not_found" } };
        if (key.startsWith("GET ")) return await operate(operation!, {}, caller);
        if (!inputFields) throw new InvalidInput("The request body must be a JSON object.");
        const fields = inputFields;
        if (key === "POST /drive/begin") return await driveBegin(fields, caller);
        if (key === "POST /browser-lease/acquire") return await browserLeaseAcquire(fields, caller);
        if (key === "POST /browser-lease/note") return await browserLeaseNote(fields);
        if (key === "POST /browser-lease/release") return await browserLeaseRelease(fields);
        const stopsScreenRecording = key === "POST /record/stop" && (fields.recordingId === undefined || fields.recordingId === null || fields.recordingId === "");
        const answer = key === "POST /drive/touch" ? await driveTouch(fields)
          : key === "POST /drive/release" ? await driveRelease(fields)
          : stopsScreenRecording ? await operate(OPERATIONS["POST /screen/record/stop"]!, fields, caller)
          : await operate(operation!, fields, caller);
        // The token the caller presented goes back in no response, whatever echoed it.
        const presented = fields.driveToken;
        if (typeof presented === "string" && presented.length >= 16) {
          const serialized = JSON.stringify(answer.body);
          if (serialized.includes(presented)) return { status: answer.status, body: JSON.parse(serialized.split(presented).join("[redacted]")) };
        }
        return answer;
      } catch (error) {
        if (error instanceof InvalidInput) return { status: 400, body: { error: "invalid_params", detail: error.message } };
        throw error;
      }
    },
  };
}

let shared: HostAgentComputer | undefined;

function resolveHostAgentComputer(service?: HostAgentComputer): HostAgentComputer {
  return service ?? (shared ??= createHostAgentComputer());
}

function isLocalHostComputerTransport(request: RuntimeHttpRequestLike): boolean {
  const context = request.transportContext;
  if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped || context.peer)
    || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
    return false;
  }
  return true;
}

type ValidatedComputerRpcRoute =
  | { ok: true; route: string; fullRoute: string; method: "GET" | "POST" }
  | { ok: false; status: number; body: HostAgentComputerError };

function validateMeshComputerRpcRoute(rawRoute: unknown): ValidatedComputerRpcRoute {
  if (typeof rawRoute !== "string" || !rawRoute.trim()) {
    return {
      ok: false,
      status: 400,
      body: { error: "invalid_params", detail: 'route is required (for example "GET /capabilities" or "POST /click").' },
    };
  }
  if (!MESH_COMPUTER_RPC_ALLOWED_ROUTES.has(rawRoute)) {
    return {
      ok: false,
      status: 403,
      body: {
        error: "route_not_allowed",
        detail: `Computer RPC route "${rawRoute.slice(0, 128)}" is not allowed.`,
      },
    };
  }
  const method = rawRoute.startsWith("GET ") ? "GET" : "POST";
  const fullRoute = rawRoute.replace(" ", ` ${HOST_AGENT_COMPUTER_PREFIX}`);
  return { ok: true, route: rawRoute, fullRoute, method };
}

function validateRpcSubBody(
  computer: HostAgentComputer,
  validated: Extract<ValidatedComputerRpcRoute, { ok: true }>,
  rawBody: unknown,
): { ok: true; body: unknown } | { ok: false; status: number; body: HostAgentComputerError } {
  if (validated.method === "GET") {
    if (rawBody !== undefined && rawBody !== null) {
      if (typeof rawBody !== "object" || Array.isArray(rawBody) || Object.keys(rawBody as Record<string, unknown>).length > 0) {
        return {
          ok: false,
          status: 400,
          body: { error: "invalid_params", detail: `GET computer RPC route "${validated.route}" does not take a request body.` },
        };
      }
    }
    return { ok: true, body: undefined };
  }
  const subBody = rawBody === undefined ? {} : rawBody;
  if (!subBody || typeof subBody !== "object" || Array.isArray(subBody)) {
    return {
      ok: false,
      status: 400,
      body: { error: "invalid_params", detail: "body must be a JSON object." },
    };
  }
  const limit = computer.bodyLimit(validated.fullRoute) ?? HOST_AGENT_COMPUTER_LIMITS.bodyBytes;
  const serializedBytes = Buffer.byteLength(JSON.stringify(subBody), "utf8");
  if (serializedBytes > limit) {
    return {
      ok: false,
      status: 400,
      body: { error: "invalid_params", detail: `body exceeds the ${limit}-byte limit for ${validated.route}.` },
    };
  }
  return { ok: true, body: subBody };
}

const RPC_ENVELOPE_MAX_BYTES = HOST_AGENT_COMPUTER_LIMITS.textBodyBytes + 4_096;

export type MeshComputerRpcRouteContext = {
  operatorHub?: OperatorHubStore;
  peerNode?: (keyId: string) => string | undefined;
};

/**
 * Serves POST /v1/mesh/computer/rpc (control tier).
 *
 * Executes an explicitly allowlisted Scout Computer sub-route on behalf of an
 * authenticated control-tier mesh peer, enforcing the host's computerPolicy
 * under the verified `peer:<nodeId|keyId>` identity while keeping local-only
 * /v1/host-agent/computer/* routes and /allowances/* completely inaccessible.
 */
export async function handleMeshComputerRpc(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  service?: HostAgentComputer,
  routeContext?: MeshComputerRpcRouteContext,
): Promise<boolean> {
  if (!(request.method === "POST" && url.pathname === "/v1/mesh/computer/rpc")) return false;

  const context = request.transportContext;
  const peer = context?.peer;
  if (!context || !peer || context.guest || context.scoped || peer.tier !== "control" || !peer.keyId?.trim() || request.headers.origin) {
    json(response, 403, { error: "mesh_peer_required", detail: "This route requires an authenticated control-tier mesh peer." });
    return true;
  }

  let envelope: unknown;
  try {
    envelope = await readRequestBody<unknown>(request, { maxBytes: RPC_ENVELOPE_MAX_BYTES });
  } catch (error) {
    badRequest(response, error);
    return true;
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    json(response, 400, { error: "invalid_params", detail: "The request body must be a JSON object." });
    return true;
  }

  const fields = envelope as Record<string, unknown>;
  const validated = validateMeshComputerRpcRoute(fields.route);
  if (!validated.ok) {
    json(response, validated.status, validated.body);
    return true;
  }

  const computer = resolveHostAgentComputer(service);
  const bodyCheck = validateRpcSubBody(computer, validated, fields.body);
  if (!bodyCheck.ok) {
    json(response, bodyCheck.status, bodyCheck.body);
    return true;
  }

  let policy: ComputerPolicy | undefined;
  try {
    policy = routeContext?.operatorHub
      ? routeContext.operatorHub.computerPolicy()
      : computer.computerPolicy?.();
  } catch {
    // An unavailable host policy cannot authorize a remote request.
  }
  if (!policy) {
    json(response, 403, { error: "policy_denied", detail: "Remote computer access requires a host computer policy." });
    return true;
  }

  const peerKeyId = peer.keyId.trim();
  const peerNodeId = routeContext?.peerNode?.(peerKeyId)?.trim() || undefined;
  const caller: HostAgentComputerCaller = {
    local: false,
    trustedPeer: true,
    agent: `peer:${peerNodeId || peerKeyId}`,
    identityVerified: true,
    policy,
  };

  const answer = await computer.handle(validated.fullRoute, bodyCheck.body, caller);
  json(response, 200, { status: answer.status, body: answer.body });
  return true;
}

export type HostComputerRpcProxyContext = {
  operatorHub?: OperatorHubStore;
  verifiedAgentId?: string;
  resolveHost?: (host: string) => MeshHostResolution;
  forwardPeerRpc?: (
    brokerUrl: string,
    payload: { route: string; body?: Record<string, unknown> },
    options: { timeoutMs: number },
  ) => Promise<{ status: number; body: unknown }>;
};

function isRpcTimeoutError(error: unknown): boolean {
  if (error instanceof PeerTimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  return name === "TimeoutError" || name === "AbortError" || code === "ETIMEDOUT" || code === "ABORT_ERR";
}

/**
 * Serves POST /v1/hosts/computer/rpc (local tier, loopback/unix-socket only).
 *
 * Resolves `host` via `resolveMeshHost`: local host executes symmetrically
 * against the local HostAgentComputer; trusted reachable peers forward to
 * `POST /v1/mesh/computer/rpc` with bounded per-request timeouts.
 */
export async function handleHostComputerRpc(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  service?: HostAgentComputer,
  routeContext?: HostComputerRpcProxyContext,
): Promise<boolean> {
  if (!(request.method === "POST" && url.pathname === "/v1/hosts/computer/rpc")) return false;

  if (!isLocalHostComputerTransport(request)) {
    json(response, 403, { error: "local_only" });
    return true;
  }

  let envelope: unknown;
  try {
    envelope = await readRequestBody<unknown>(request, { maxBytes: RPC_ENVELOPE_MAX_BYTES });
  } catch (error) {
    badRequest(response, error);
    return true;
  }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    json(response, 400, { error: "invalid_params", detail: "The request body must be a JSON object." });
    return true;
  }

  const fields = envelope as Record<string, unknown>;
  const rawHost = fields.host;
  if (typeof rawHost !== "string" || !rawHost.trim() || rawHost.length > 256 || /[\u0000-\u001f\u007f]/.test(rawHost)) {
    json(response, 400, { error: "invalid_params", detail: "host is required." });
    return true;
  }
  const host = rawHost.trim();

  const validated = validateMeshComputerRpcRoute(fields.route);
  if (!validated.ok) {
    json(response, validated.status, validated.body);
    return true;
  }

  const rawTimeout = fields.timeoutMs;
  if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
    json(response, 400, { error: "invalid_params", detail: "timeoutMs must be a positive number." });
    return true;
  }
  const timeoutMs = Math.min(Math.max(Math.round(rawTimeout ?? 15_000), 1_000), 60_000);

  const computer = resolveHostAgentComputer(service);
  const bodyCheck = validateRpcSubBody(computer, validated, fields.body);
  if (!bodyCheck.ok) {
    json(response, bodyCheck.status, bodyCheck.body);
    return true;
  }

  if (!routeContext?.resolveHost) {
    json(response, 503, { error: "mesh_host_resolution_unavailable", detail: "Mesh host resolution is unavailable on this runtime." });
    return true;
  }

  const resolution = routeContext.resolveHost(host);
  if (resolution.kind === "local") {
    const headerAgent = typeof request.headers["x-openscout-agent"] === "string"
      ? request.headers["x-openscout-agent"].trim()
      : undefined;
    const localCaller: HostAgentComputerCaller = {
      local: true,
      agent: routeContext.verifiedAgentId ?? headerAgent,
      identityVerified: Boolean(routeContext.verifiedAgentId),
      ...(routeContext.operatorHub ? { policy: routeContext.operatorHub.computerPolicy() } : {}),
    };
    const answer = await computer.handle(validated.fullRoute, bodyCheck.body, localCaller);
    json(response, 200, { status: answer.status, body: answer.body });
    return true;
  }

  if (resolution.kind === "unknown") {
    json(response, 400, {
      error: "host_unknown",
      detail: `No mesh host matches "${host}".${resolution.knownHosts.length ? ` Known hosts: ${resolution.knownHosts.join(", ")}.` : ""}`,
      knownHosts: resolution.knownHosts,
    });
    return true;
  }

  if (resolution.kind === "ambiguous") {
    json(response, 400, {
      error: "host_ambiguous",
      detail: `Host "${host}" matches more than one mesh machine (${resolution.nodes.map((node) => node.id).join(", ")}). Use the exact node id.`,
      candidates: resolution.nodes.map((node) => ({ id: node.id, name: node.name })),
    });
    return true;
  }

  if (resolution.kind === "not_trusted") {
    json(response, 403, {
      error: "host_not_trusted",
      detail: `Host "${host}" (${resolution.node.id}) is in the mesh but not an enrolled trusted peer. Enroll it with \`scout mesh enroll\`.`,
      nodeId: resolution.node.id,
    });
    return true;
  }

  if (resolution.kind === "unreachable" || !resolution.node.brokerUrl) {
    json(response, 503, {
      error: "host_unreachable",
      retryable: true,
      detail: `Host "${host}" (${resolution.node.id}) is currently unreachable.`,
      nodeId: resolution.node.id,
    });
    return true;
  }

  if (!routeContext.forwardPeerRpc) {
    json(response, 503, {
      error: "mesh_computer_proxy_unavailable",
      detail: "Remote computer RPC forwarding is unavailable on this runtime.",
    });
    return true;
  }

  try {
    const forwarded = await routeContext.forwardPeerRpc(
      resolution.node.brokerUrl,
      {
        route: validated.route,
        ...(validated.method === "POST" ? { body: bodyCheck.body as Record<string, unknown> } : {}),
      },
      { timeoutMs },
    );
    if (!forwarded || typeof forwarded !== "object" || !Number.isInteger(forwarded.status) || forwarded.status < 200 || forwarded.status > 599) {
      json(response, 502, {
        error: "invalid_peer_response",
        detail: `Host "${host}" returned an invalid computer RPC response.`,
      });
      return true;
    }
    json(response, 200, { status: forwarded.status, body: forwarded.body });
    return true;
  } catch (error) {
    if (isRpcTimeoutError(error)) {
      json(response, 504, {
        error: "peer_timeout",
        retryable: true,
        detail: `Host "${host}" did not answer computer RPC within ${timeoutMs}ms.`,
      });
      return true;
    }
    if (isMeshPeerTrustError(error)) {
      json(response, 403, {
        error: "peer_trust_error",
        detail: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/\breturned (?:401|403):/.test(message)) {
      json(response, 403, {
        error: "peer_rejected",
        detail: `Host "${host}" rejected computer RPC: ${message}`,
      });
      return true;
    }
    if (/\breturned 404:/.test(message)) {
      json(response, 503, {
        error: "peer_computer_rpc_unsupported",
        detail: `Host "${host}" does not support mesh computer RPC; update Scout on that machine.`,
      });
      return true;
    }
    json(response, 503, {
      error: "peer_unreachable",
      retryable: true,
      detail: `Failed to forward computer RPC to host "${host}": ${message}`,
    });
    return true;
  }
}

/**
 * Serves /v1/host-agent/computer/*. Local only, by the same rule as the
 * terminal routes: this acts on the machine's own desktop, so no remote,
 * guest, scoped, browser-origin or forwarded request may reach it, whatever
 * mode the mesh gate runs in.
 */
export async function handleHostAgentComputerRoute(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  service?: HostAgentComputer,
  routeContext?: { operatorHub?: OperatorHubStore; verifiedAgentId?: string },
): Promise<boolean> {
  if (!url.pathname.startsWith(`${HOST_AGENT_COMPUTER_PREFIX}/`)) return false;
  const starts = request.method === "POST" && url.pathname === "/v1/host-agent/computer/start";
  const reads = request.method === "GET" && (url.pathname === "/v1/host-agent/computer/capabilities" || url.pathname === "/v1/host-agent/computer/drive/status" || url.pathname === "/v1/host-agent/computer/browser-lease/status" || url.pathname === "/v1/host-agent/computer/allowances" || url.pathname === "/v1/host-agent/computer/wm/windows");
  const allowances = request.method === "POST" && (url.pathname === "/v1/host-agent/computer/allowances/remove" || url.pathname === "/v1/host-agent/computer/allowances/remove-all" || url.pathname === "/v1/host-agent/computer/allowances/show");
  const drives = request.method === "POST" && (url.pathname === "/v1/host-agent/computer/drive/begin" || url.pathname === "/v1/host-agent/computer/drive/touch" || url.pathname === "/v1/host-agent/computer/drive/release" || url.pathname === "/v1/host-agent/computer/browser-lease/acquire" || url.pathname === "/v1/host-agent/computer/browser-lease/note" || url.pathname === "/v1/host-agent/computer/browser-lease/release");
  const observes = request.method === "POST" && (url.pathname === "/v1/host-agent/computer/windows/order" || url.pathname === "/v1/host-agent/computer/windows/list" || url.pathname === "/v1/host-agent/computer/inspect" || url.pathname === "/v1/host-agent/computer/ocr" || url.pathname === "/v1/host-agent/computer/screenshot");
  const windows = request.method === "POST" && (url.pathname === "/v1/host-agent/computer/activate" || url.pathname === "/v1/host-agent/computer/window/frame" || url.pathname === "/v1/host-agent/computer/window/set-frame");
  const acts = request.method === "POST" && (url.pathname === "/v1/host-agent/computer/click" || url.pathname === "/v1/host-agent/computer/scroll" || url.pathname === "/v1/host-agent/computer/drag" || url.pathname === "/v1/host-agent/computer/key" || url.pathname === "/v1/host-agent/computer/text" || url.pathname === "/v1/host-agent/computer/press" || url.pathname === "/v1/host-agent/computer/set-value" || url.pathname === "/v1/host-agent/computer/launch");
  const screens = request.method === "POST" && (url.pathname === "/v1/host-agent/computer/screen/open" || url.pathname === "/v1/host-agent/computer/screen/close" || url.pathname === "/v1/host-agent/computer/screen/status" || url.pathname === "/v1/host-agent/computer/screen/snapshot" || url.pathname === "/v1/host-agent/computer/screen/pip" || url.pathname === "/v1/host-agent/computer/screen/record/start" || url.pathname === "/v1/host-agent/computer/screen/record/stop" || url.pathname === "/v1/host-agent/computer/screen/place" || url.pathname === "/v1/host-agent/computer/screen/focus" || url.pathname === "/v1/host-agent/computer/screen/share" || url.pathname === "/v1/host-agent/computer/record/stop");
  const arranges = request.method === "POST" && (url.pathname === "/v1/host-agent/computer/wm/arrange" || url.pathname === "/v1/host-agent/computer/wm/stage" || url.pathname === "/v1/host-agent/computer/wm/undo");
  if (!(starts || reads || allowances || drives || observes || windows || acts || screens || arranges)) return false;

  if (!isLocalHostComputerTransport(request)) {
    json(response, 403, { error: "local_only" }); return true;
  }
  const computer = resolveHostAgentComputer(service);
  const route = `${request.method} ${url.pathname}`;
  let input: unknown;
  if (request.method === "POST") {
    try { input = await readRequestBody<unknown>(request, { maxBytes: computer.bodyLimit(route) ?? HOST_AGENT_COMPUTER_LIMITS.bodyBytes }); }
    catch (error) { badRequest(response, error); return true; }
  }
  const headerAgent = typeof request.headers["x-openscout-agent"] === "string"
    ? request.headers["x-openscout-agent"].trim()
    : undefined;
  const caller: HostAgentComputerCaller = {
    local: true,
    agent: routeContext?.verifiedAgentId ?? headerAgent,
    identityVerified: Boolean(routeContext?.verifiedAgentId),
    ...(routeContext?.operatorHub ? { policy: routeContext.operatorHub.computerPolicy() } : {}),
  };
  const answer = await computer.handle(route, input, caller);
  json(response, answer.status, answer.body);
  return true;
}
