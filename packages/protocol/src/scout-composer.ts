import { parseAgentIdentity } from "./agent-identity.js";
import { AGENT_HARNESSES, type AgentHarness } from "./actors.js";
import type { ScoutRouteTarget } from "./scout-dispatch.js";
import { normalizeScoutSessionHost, parseScoutSessionHostAddress } from "./session-handle.js";

export const SCOUT_COMPOSER_ROUTE_OPERATOR = ">>" as const;
export const SCOUT_TARGET_HANDLE_SHORTHAND = "⌖" as const;

export type ScoutComposerRouteDiagnosticCode =
  | "missing_target"
  | "invalid_target";

export interface ScoutComposerRouteDiagnostic {
  code: ScoutComposerRouteDiagnosticCode;
  message: string;
  start: number;
  end: number;
}

export interface ScoutComposerRoute {
  operator: typeof SCOUT_COMPOSER_ROUTE_OPERATOR;
  token: string;
  target: ScoutRouteTarget;
  operatorStart: number;
  operatorEnd: number;
  targetStart: number;
  targetEnd: number;
}

export interface ScoutComposerRouteParseResult {
  route: ScoutComposerRoute | null;
  body: string;
  diagnostics: ScoutComposerRouteDiagnostic[];
}

const WHITESPACE_PATTERN = /\s/;
const TRAILING_TARGET_PUNCTUATION_PATTERN = /[.,!?;)\]}]+$/;
const ROUTE_VALUE_PATTERN = /^\S+$/;
const AGENT_LABEL_START_PATTERN = /^[A-Za-z0-9]/;
const SESSION_ROUTE_HARNESSES = new Set<AgentHarness>(AGENT_HARNESSES);

function findRouteOperator(input: string): { start: number; end: number } | null {
  let searchFrom = 0;

  while (searchFrom < input.length) {
    const index = input.indexOf(SCOUT_COMPOSER_ROUTE_OPERATOR, searchFrom);
    if (index === -1) {
      return null;
    }

    const previous = index > 0 ? input[index - 1] : "";
    if (index === 0 || WHITESPACE_PATTERN.test(previous)) {
      return {
        start: index,
        end: index + SCOUT_COMPOSER_ROUTE_OPERATOR.length,
      };
    }

    searchFrom = index + SCOUT_COMPOSER_ROUTE_OPERATOR.length;
  }

  return null;
}

function routeBodyWithoutTarget(input: string, start: number, end: number): string {
  return `${input.slice(0, start)} ${input.slice(end)}`.replace(/\s+/g, " ").trim();
}

function trimRouteTargetToken(value: string): string {
  return value
    .trim()
    .replace(TRAILING_TARGET_PUNCTUATION_PATTERN, "");
}

function isRouteValue(value: string): boolean {
  return value.length > 0 && ROUTE_VALUE_PATTERN.test(value);
}

function parseAgentLabelTarget(value: string): ScoutRouteTarget | null {
  const label = value.replace(/^@+/, "");
  if (!AGENT_LABEL_START_PATTERN.test(label)) {
    return null;
  }
  if (!parseAgentIdentity(label)) {
    return null;
  }
  return { kind: "agent_label", label, value };
}

function parseTargetHandleTarget(rawValue: string): ScoutRouteTarget | null {
  const handle = rawValue.replace(/^[@⌖]+/, "");
  if (!isRouteValue(handle)) {
    return null;
  }
  return { kind: "target_handle", handle, value: `target:${handle}` };
}

function parseRouteAliasTarget(rawValue: string): ScoutRouteTarget | null {
  const alias = rawValue.replace(/^@+/, "").trim().toLowerCase();
  if (!isRouteValue(alias)) return null;
  return { kind: "route_alias", alias, value: `alias:${alias}` };
}

const SESSION_HOST_QUALIFIER_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

function parseSessionHostAddressTarget(value: string): ScoutRouteTarget | null {
  const address = parseScoutSessionHostAddress(value);
  if (!address) {
    return null;
  }
  return {
    kind: "session_id",
    sessionId: address.handle,
    host: address.host,
    value: `session:${address.handle}@${address.host}`,
  };
}

/**
 * Canonical observed session ref emitted by `session_radar`, `session_peek`,
 * and `search`: `<nodeId>/<harness>/<nativeSessionId>`. Never matches
 * filesystem paths (`/…`, `./…`, `~/…`) or 2-segment repository names.
 */
function parseObservedSessionRefTarget(rawValue: string): ScoutRouteTarget | null {
  if (!isRouteValue(rawValue) || rawValue.startsWith("/") || rawValue.startsWith(".") || rawValue.startsWith("~")) {
    return null;
  }
  const parts = rawValue.split("/");
  if (parts.length !== 3) {
    return null;
  }
  const [rawNode, rawHarness, sessionId] = parts;
  if (!rawNode || !rawHarness || !sessionId || rawNode.includes(":")) {
    return null;
  }
  const harness = rawHarness.toLowerCase() as AgentHarness;
  if (!SESSION_ROUTE_HARNESSES.has(harness)) {
    return null;
  }
  const host = normalizeScoutSessionHost(rawNode);
  if (!host || !SESSION_HOST_QUALIFIER_PATTERN.test(host) || !isRouteValue(sessionId)) {
    return null;
  }
  return {
    kind: "session_id",
    sessionId,
    harness,
    host,
    value: `session:${harness}:${sessionId}@${host}`,
  };
}

// Radar exposes native UUIDs. Only bare v4/v7 IDs are shorthand here, so
// @<label>, agent:<label> and id:<agent> remain explicit agent selectors.
const NATIVE_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function nativeSessionUuid(to: string | undefined): string | undefined {
  const value = to?.trim();
  return value && NATIVE_SESSION_UUID.test(value) ? value : undefined;
}

function mergeSessionHostQualifiers(
  embeddedHost: string | undefined,
  explicitHost: string | undefined,
): { ok: true; host?: string } | { ok: false; message: string } {
  const left = normalizeScoutSessionHost(embeddedHost);
  const right = normalizeScoutSessionHost(explicitHost);
  if (explicitHost !== undefined && !right) return { ok: false, message: "invalid session host" };
  if (!left && !right) return { ok: true };
  if (!left) return { ok: true, host: right };
  if (!right || left === right) return { ok: true, host: left };
  // Allow `<host>-<mesh>` node ids alongside `<host>` machine qualifiers, keeping the more specific one.
  if (left.startsWith(`${right}-`)) return { ok: true, host: left };
  if (right.startsWith(`${left}-`)) return { ok: true, host: right };
  return {
    ok: false,
    message: `conflicting session host: target specifies "${embeddedHost}" while --on/on specifies "${explicitHost}"`,
  };
}

type SessionRoute = Extract<ScoutRouteTarget, { kind: "session_id" }>;

/** The CLI and the HTTP bridge must deliver the same exact-session target. */
export function qualifyScoutSessionTarget(
  parsed: SessionRoute,
  options: { host?: string; sessionProjectPath?: string; forkIfLive?: boolean } = {},
): { ok: true; target: SessionRoute } | { ok: false; message: string } {
  const merged = mergeSessionHostQualifiers(parsed.host, options.host);
  if (!merged.ok) return merged;
  const host = merged.host;
  const projectPath = options.sessionProjectPath?.trim() || parsed.projectPath?.trim();
  const base = parsed.harness ? `session:${parsed.harness}:${parsed.sessionId}` : `session:${parsed.sessionId}`;
  return {
    ok: true,
    target: {
      ...parsed,
      ...(host ? { host } : {}),
      ...(projectPath ? { projectPath } : {}),
      ...(options.forkIfLive ? { forkIfLive: true } : {}),
      value: host ? `${base}@${host}` : (parsed.value ?? base),
    },
  };
}

function parseSessionRouteTarget(rawValue: string): ScoutRouteTarget | null {
  const value = rawValue.replace(/^@+/, "");
  if (!isRouteValue(value)) {
    return null;
  }

  const hostAddress = parseSessionHostAddressTarget(value);
  if (hostAddress) {
    return hostAddress;
  }

  const observedRef = parseObservedSessionRefTarget(value);
  if (observedRef) {
    return observedRef;
  }

  // An unqualified native ID is opaque. Only a handle (above) or a
  // recognized harness gives @ a routing meaning.
  const separator = value.indexOf(":");
  const harness = separator > 0 ? value.slice(0, separator) as AgentHarness : undefined;
  let sessionId = value.slice(separator + 1);
  if (!harness || !SESSION_ROUTE_HARNESSES.has(harness) || !isRouteValue(sessionId)) {
    return { kind: "session_id", sessionId: value, value: `session:${value}` };
  }

  let host: string | undefined;
  const at = sessionId.indexOf("@");
  if (at > 0 && at === sessionId.lastIndexOf("@")) {
    const candidate = normalizeScoutSessionHost(sessionId.slice(at + 1));
    if (SESSION_HOST_QUALIFIER_PATTERN.test(candidate)) {
      sessionId = sessionId.slice(0, at);
      host = candidate;
    }
  }

  const base = `session:${harness}:${sessionId}`;
  return {
    kind: "session_id",
    sessionId,
    harness,
    ...(host ? { host } : {}),
    value: host ? `${base}@${host}` : base,
  };
}

function parsePrefixedRouteTarget(prefix: string, rawValue: string): ScoutRouteTarget | null {
  const value = rawValue.replace(/^@+/, "");
  if (!isRouteValue(value)) {
    return null;
  }

  if (prefix === "agent" || prefix === "a") {
    return parseAgentLabelTarget(value);
  }
  if (prefix === "alias" || prefix === "route-alias" || prefix === "route_alias") {
    return parseRouteAliasTarget(rawValue);
  }
  if (prefix === "target" || prefix === "target-handle" || prefix === "target_handle") {
    return parseTargetHandleTarget(rawValue);
  }
  if (prefix === "ref" || prefix === "binding" || prefix === "binding-ref") {
    return { kind: "binding_ref", ref: value, value: `ref:${value}` };
  }
  if (prefix === "project" || prefix === "project-path" || prefix === "project_path") {
    return { kind: "project_path", projectPath: value, value: `project:${value}` };
  }
  if (prefix === "id" || prefix === "agent-id" || prefix === "agent_id") {
    return { kind: "agent_id", agentId: value, value: `id:${value}` };
  }
  if (prefix === "session" || prefix === "session-id" || prefix === "session_id" || prefix === "sid" || prefix === "s") {
    return parseSessionRouteTarget(rawValue);
  }
  if (prefix === "channel" || prefix === "chan" || prefix === "ch") {
    return { kind: "channel", channel: value, value: `channel:${value}` };
  }

  return null;
}

export function parseScoutComposerRouteTarget(value: string): ScoutRouteTarget | null {
  const token = trimRouteTargetToken(value);
  if (!isRouteValue(token)) {
    return null;
  }

  if (token === "broadcast") {
    return { kind: "broadcast", value: token };
  }

  if (token.startsWith(SCOUT_TARGET_HANDLE_SHORTHAND)) {
    return parseTargetHandleTarget(token);
  }

  const separatorIndex = token.indexOf(":");
  if (separatorIndex > 0) {
    const prefix = token.slice(0, separatorIndex).toLowerCase();
    const rawValue = token.slice(separatorIndex + 1);
    const prefixed = parsePrefixedRouteTarget(prefix, rawValue);
    if (prefixed) {
      return prefixed;
    }
  }

  // Bare `sess.<token>@<host>` — the copyable session address. Agent labels
  // never contain `@`, so this cannot shadow an existing selector.
  const hostAddress = parseSessionHostAddressTarget(token);
  if (hostAddress) {
    return hostAddress;
  }

  // Canonical `<nodeId>/<harness>/<nativeSessionId>` ref returned by Radar,
  // Peek, and Search (`hit.address`).
  const observedRef = parseObservedSessionRefTarget(token);
  if (observedRef) {
    return observedRef;
  }

  // A bare native v4/v7 id names a session. `@<uuid>` stays an agent label.
  const nativeId = nativeSessionUuid(token);
  if (nativeId) {
    return parseSessionRouteTarget(nativeId);
  }

  return parseAgentLabelTarget(token);
}

export function parseScoutComposerRoute(input: string): ScoutComposerRouteParseResult {
  const operator = findRouteOperator(input);
  if (!operator) {
    return {
      route: null,
      body: input.trim(),
      diagnostics: [],
    };
  }

  let targetStart = operator.end;
  while (targetStart < input.length && WHITESPACE_PATTERN.test(input[targetStart] ?? "")) {
    targetStart += 1;
  }

  if (targetStart >= input.length) {
    return {
      route: null,
      body: routeBodyWithoutTarget(input, operator.start, operator.end),
      diagnostics: [{
        code: "missing_target",
        message: "route operator requires a target after >>",
        start: operator.start,
        end: operator.end,
      }],
    };
  }

  let targetEnd = targetStart;
  while (targetEnd < input.length && !WHITESPACE_PATTERN.test(input[targetEnd] ?? "")) {
    targetEnd += 1;
  }

  const rawToken = input.slice(targetStart, targetEnd);
  const token = trimRouteTargetToken(rawToken);
  const target = parseScoutComposerRouteTarget(token);
  if (!target) {
    return {
      route: null,
      body: routeBodyWithoutTarget(input, operator.start, targetEnd),
      diagnostics: [{
        code: "invalid_target",
        message: `invalid route target: ${rawToken}`,
        start: targetStart,
        end: targetEnd,
      }],
    };
  }

  return {
    route: {
      operator: SCOUT_COMPOSER_ROUTE_OPERATOR,
      token,
      target,
      operatorStart: operator.start,
      operatorEnd: operator.end,
      targetStart,
      targetEnd,
    },
    body: routeBodyWithoutTarget(input, operator.start, targetEnd),
    diagnostics: [],
  };
}
