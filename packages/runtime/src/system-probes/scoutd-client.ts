import type { RuntimeEnv } from "../portable-types.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Socket } from "node:net";

import {
  ProbeBackendError,
  probeRunOutput,
  type ProbeBackendMetadata,
  type ProbeCtx,
  type ProbeRunOutput,
} from "./registry.js";
import {
  expectedScoutHostExecVerbSchemaVersion,
  expectedScoutHostProbeSchemaVersion,
} from "./scout-host-catalog.js";
import { resolveOpenScoutSocketDirectory } from "../instance.js";
import { resolveOpenScoutHomeForEnv } from "../support-paths.js";

const CAPABILITIES_SCHEMA = "openscout.probe.capabilities/v1";
const REQUEST_SCHEMA = "openscout.probe.request/v1";
const SNAPSHOT_SCHEMA = "openscout.probe.snapshot/v1";
const ERROR_SCHEMA = "openscout.probe.error/v1";
const EXEC_REQUEST_SCHEMA = "openscout.exec.request/v1";
const EXEC_RESPONSE_SCHEMA = "openscout.exec.response/v1";
const CAPABILITY_RECHECK_MS = 10_000;
const SOCKET_TIMEOUT_MS = 900;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export type ScoutdProbeFamilyCapability = {
  probeId: string;
  schemaVersion: number;
  ttlMs: number;
};

export type ScoutdExecVerbCapability = {
  verb: string;
  schemaVersion: number;
};

export type ScoutdProbeClientDiagnostics = {
  socketPath: string;
  socketExists: boolean;
  daemonObserved: boolean;
  daemonVersion: string | null;
  supportedProbeIds: string[];
  supportedExecVerbs: string[];
  lastCapabilityCheckAt: number | null;
  lastError: string | null;
};

type Capabilities = {
  daemonVersion: string;
  families: Map<string, ScoutdProbeFamilyCapability>;
  verbs: Map<string, ScoutdExecVerbCapability>;
};

type ScoutdSnapshotResponse<T> = {
  schema: typeof SNAPSHOT_SCHEMA;
  probeId: string;
  key?: string | null;
  generatedAt: number;
  ttlMs: number;
  value: T;
  error: { code?: string; message?: string; timedOut?: boolean; timed_out?: boolean } | null;
  daemonVersion: string;
};

type LocalOutcome = { state: "local"; fallbackSince?: number; fallbackReason?: string };
type ScoutdProbeOutcome<T> = LocalOutcome | { state: "scoutd"; value: T; generatedAt: number; daemonVersion: string };

type ScoutdExecResponse<T> = {
  schema: typeof EXEC_RESPONSE_SCHEMA;
  verb: string;
  ok: boolean;
  value?: T;
  error?: { code?: string; message?: string; timedOut?: boolean; timed_out?: boolean } | null;
  daemonVersion: string;
};

type ScoutdExecOutcome<T> = LocalOutcome | { state: "scoutd"; value: T; daemonVersion: string };

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fallbackMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return String(error);
}

export class ScoutdExecResponseError extends Error {
  code: string;
  timedOut: boolean;

  constructor(message: string, options: { code?: string; timedOut?: boolean } = {}) {
    super(message);
    this.name = "ScoutdExecResponseError";
    this.code = options.code ?? "exec_error";
    this.timedOut = options.timedOut ?? false;
  }
}

export class ScoutdProbeResponseError extends Error {
  code: string;
  timedOut: boolean;

  constructor(message: string, options: { code?: string; timedOut?: boolean } = {}) {
    super(message);
    this.name = "ScoutdProbeResponseError";
    this.code = options.code ?? "probe_error";
    this.timedOut = options.timedOut ?? false;
  }
}

export function resolveScoutdProbesSocketPath(env: RuntimeEnv = process.env): string {
  const explicit = env.OPENSCOUT_PROBES_SOCKET?.trim();
  if (explicit) {
    return explicit;
  }
  const preferred = join(resolveOpenScoutSocketDirectory({ env }), "probes.sock");
  if (existsSync(preferred)) return preferred;
  const openScoutHome = resolveOpenScoutHomeForEnv(env);
  const legacy = join(openScoutHome, "run", "scoutd-probes.sock");
  if (existsSync(legacy)) return legacy;
  return preferred;
}

export class ScoutdProbeClient {
  private capabilities: Capabilities | null = null;
  private lastCapabilityCheckAt: number | null = null;
  private lastError: string | null = null;
  private daemonObserved = false;
  private readonly fallbacks = new Map<string, LocalOutcome>();

  constructor(private readonly env: RuntimeEnv = process.env) {}

  private fallback(key: string, reason: string): LocalOutcome {
    const held = this.fallbacks.get(key);
    if (held?.fallbackReason === reason) return { ...held };
    const local: LocalOutcome = { state: "local", fallbackSince: Date.now(), fallbackReason: reason };
    this.fallbacks.set(key, local);
    return { ...local };
  }

  private async negotiate(kind: "probe" | "exec", id: string, key: string, timeoutMs: number) {
    const socketPath = resolveScoutdProbesSocketPath(this.env);
    if (!existsSync(socketPath)) {
      this.capabilities = null;
      this.lastError = null;
      return this.daemonObserved ? this.fallback(key, `probe socket is missing: ${socketPath}`) : { state: "local" } as const;
    }
    this.daemonObserved = true;
    const capabilities = await this.ensureCapabilities(socketPath, timeoutMs);
    if (!capabilities) return this.fallback(key, this.lastError ?? "probe capabilities unavailable");
    const served = (kind === "probe" ? capabilities.families : capabilities.verbs).get(id);
    if (!served) return this.fallback(key, `scoutd does not serve ${id}`);
    const schemaVersion = kind === "probe" ? expectedScoutHostProbeSchemaVersion(id) : expectedScoutHostExecVerbSchemaVersion(id);
    if (schemaVersion === null) return this.fallback(key, `client has no compiled schema version for ${id}`);
    if (served.schemaVersion !== schemaVersion) {
      return this.fallback(key, `scoutd serves ${id} schema v${served.schemaVersion}, expected v${schemaVersion}`);
    }
    return { state: "ready", socketPath, schemaVersion, daemonVersion: capabilities.daemonVersion } as const;
  }

  async requestProbe<T>(input: {
    probeId: string;
    key?: string;
    maxAgeMs?: number;
    timeoutMs?: number;
  }): Promise<ScoutdProbeOutcome<T>> {
    const key = `probe:${input.probeId}\u0000${input.key ?? ""}`;
    const socketTimeoutMs = probeSocketTimeoutMs(input.timeoutMs);
    const route = await this.negotiate("probe", input.probeId, key, socketTimeoutMs);
    if (route.state === "local") return route;
    const { socketPath, schemaVersion } = route;
    try {
      const response = await requestJson<ScoutdSnapshotResponse<T>>(socketPath, {
        schema: REQUEST_SCHEMA,
        schemaVersion,
        probeId: input.probeId,
        key: input.key ?? null,
        maxAgeMs: input.maxAgeMs,
        opTimeoutMs: requestOpTimeoutMs(input.timeoutMs),
      }, { timeoutMs: socketTimeoutMs });
      if (!isRecord(response) || response.schema !== SNAPSHOT_SCHEMA) {
        throw new Error("scoutd returned an invalid probe snapshot envelope");
      }
      if (response.error) {
        const error = isRecord(response.error) ? response.error : {};
        const code = readString(error.code) ?? "probe_error";
        const message = readString(error.message) ?? code;
        const timedOut = error.timedOut === true || error.timed_out === true;
        throw new ScoutdProbeResponseError(message, { code, timedOut });
      }
      this.fallbacks.delete(key);
      this.lastError = null;
      return {
        state: "scoutd",
        value: response.value,
        generatedAt: readNumber(response.generatedAt) ?? Date.now(),
        daemonVersion: readString(response.daemonVersion) ?? route.daemonVersion,
      };
    } catch (error) {
      if (!(error instanceof ScoutdProbeResponseError)) {
        this.capabilities = null;
        this.lastCapabilityCheckAt = null;
      }
      this.lastError = fallbackMessage(error);
      return this.fallback(key, this.lastError);
    }
  }

  async requestExecVerb<T>(input: {
    verb: string;
    args: Record<string, unknown>;
  }): Promise<ScoutdExecOutcome<T>> {
    const key = `exec:${input.verb}`;
    const socketTimeoutMs = execSocketTimeoutMs(input.args);
    const route = await this.negotiate("exec", input.verb, key, socketTimeoutMs);
    if (route.state === "local") return route;
    const { socketPath, schemaVersion } = route;
    try {
      const response = await requestJson<ScoutdExecResponse<T>>(socketPath, {
        schema: EXEC_REQUEST_SCHEMA,
        schemaVersion,
        verb: input.verb,
        args: input.args,
      }, { timeoutMs: socketTimeoutMs });
      if (!isRecord(response) || response.schema !== EXEC_RESPONSE_SCHEMA) {
        throw new Error("scoutd returned an invalid exec response envelope");
      }
      if (!response.ok) {
        const error = isRecord(response.error) ? response.error : {};
        const code = readString(error.code) ?? "exec_error";
        const message = readString(error.message) ?? code;
        const timedOut = error.timedOut === true || error.timed_out === true;
        throw new ScoutdExecResponseError(message, { code, timedOut });
      }
      this.fallbacks.delete(key);
      this.lastError = null;
      return {
        state: "scoutd",
        value: response.value as T,
        daemonVersion: readString(response.daemonVersion) ?? route.daemonVersion,
      };
    } catch (error) {
      if (error instanceof ScoutdExecResponseError) {
        throw error;
      }
      this.capabilities = null;
      this.lastCapabilityCheckAt = null;
      this.lastError = fallbackMessage(error);
      return this.fallback(key, this.lastError);
    }
  }

  diagnostics(): ScoutdProbeClientDiagnostics {
    const socketPath = resolveScoutdProbesSocketPath(this.env);
    return {
      socketPath,
      socketExists: existsSync(socketPath),
      daemonObserved: this.daemonObserved,
      daemonVersion: this.capabilities?.daemonVersion ?? null,
      supportedProbeIds: this.capabilities ? [...this.capabilities.families.keys()].sort() : [],
      supportedExecVerbs: this.capabilities ? [...this.capabilities.verbs.keys()].sort() : [],
      lastCapabilityCheckAt: this.lastCapabilityCheckAt,
      lastError: this.lastError,
    };
  }

  resetForTests(): void {
    this.capabilities = null;
    this.lastCapabilityCheckAt = null;
    this.lastError = null;
    this.daemonObserved = false;
    this.fallbacks.clear();
  }

  private async ensureCapabilities(socketPath: string, timeoutMs = SOCKET_TIMEOUT_MS): Promise<Capabilities | null> {
    const now = Date.now();
    if (this.capabilities && this.lastCapabilityCheckAt !== null && now - this.lastCapabilityCheckAt < CAPABILITY_RECHECK_MS) {
      return this.capabilities;
    }

    this.lastCapabilityCheckAt = now;
    try {
      const response = await requestJson<unknown>(socketPath, { schema: CAPABILITIES_SCHEMA }, { timeoutMs });
      if (!isRecord(response) || response.schema !== CAPABILITIES_SCHEMA) {
        throw new Error("scoutd returned an invalid capabilities envelope");
      }
      const daemonVersion = readString(response.daemonVersion) ?? "unknown";
      const families = new Map<string, ScoutdProbeFamilyCapability>();
      if (Array.isArray(response.families)) {
        for (const entry of response.families) {
          if (!isRecord(entry)) continue;
          const probeId = readString(entry.probeId);
          const schemaVersion = readNumber(entry.schemaVersion);
          const ttlMs = readNumber(entry.ttlMs);
          if (probeId && schemaVersion !== null && ttlMs !== null) {
            families.set(probeId, { probeId, schemaVersion, ttlMs });
          }
        }
      }
      const verbs = new Map<string, ScoutdExecVerbCapability>();
      if (Array.isArray(response.verbs)) {
        for (const entry of response.verbs) {
          if (!isRecord(entry)) continue;
          const verb = readString(entry.verb);
          const schemaVersion = readNumber(entry.schemaVersion);
          if (verb && schemaVersion !== null) {
            verbs.set(verb, { verb, schemaVersion });
          }
        }
      }
      this.capabilities = { daemonVersion, families, verbs };
      this.daemonObserved = true;
      this.lastError = null;
      return this.capabilities;
    } catch (error) {
      this.capabilities = null;
      this.lastError = fallbackMessage(error);
      return null;
    }
  }

}

let singletonClient: ScoutdProbeClient | null = null;

export function getScoutdProbeClient(): ScoutdProbeClient {
  singletonClient ??= new ScoutdProbeClient();
  return singletonClient;
}

export function resetScoutdProbeClientForTests(): void {
  singletonClient?.resetForTests();
  singletonClient = null;
}

export async function runWithScoutdFallback<T>(input: {
  probeId: string;
  key?: string;
  ctx: ProbeCtx;
  local: () => Promise<T>;
}): Promise<ProbeRunOutput<T>> {
  const client = getScoutdProbeClient();
  const scoutd = await client.requestProbe<T>({
    probeId: input.probeId,
    key: input.key,
    maxAgeMs: input.ctx.maxAgeMs,
    timeoutMs: input.ctx.timeoutMs,
  });

  if (scoutd.state === "scoutd") {
    return probeRunOutput(scoutd.value, {
      backend: "scoutd",
      generatedAt: scoutd.generatedAt,
    });
  }

  const metadata: ProbeBackendMetadata = scoutd.fallbackSince
    ? {
        backend: "local-fallback",
        fallbackSince: scoutd.fallbackSince,
        fallbackReason: scoutd.fallbackReason ?? "scoutd unavailable",
      }
    : { backend: "local" };

  try {
    const local = await input.local();
    return probeRunOutput(local, metadata);
  } catch (error) {
    throw new ProbeBackendError(
      error instanceof Error ? error.message : String(error),
      metadata,
      error,
    );
  }
}

function probeSocketTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return SOCKET_TIMEOUT_MS;
  }
  return Math.max(SOCKET_TIMEOUT_MS, Math.min(Math.max(0, timeoutMs) + 1_000, 31_000));
}

function requestOpTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return undefined;
  }
  return Math.max(0, Math.floor(timeoutMs));
}

function execSocketTimeoutMs(args: Record<string, unknown>): number {
  const timeoutMs = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
    ? Math.max(0, args.timeoutMs)
    : 5_000;
  return Math.max(SOCKET_TIMEOUT_MS, Math.min(timeoutMs + 1_000, 31_000));
}

function requestJson<T>(
  socketPath: string,
  payload: unknown,
  { timeoutMs = SOCKET_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const request = `${JSON.stringify(payload)}\n`;
    let response = "";
    let settled = false;
    let close: () => void;
    const timer = setTimeout(() => finish(new Error(`scoutd probe socket timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { close(); } catch { /* best-effort close */ }
      if (error) return reject(error);
      try {
        const parsed: unknown = JSON.parse(response);
        if (isRecord(parsed) && parsed.schema === ERROR_SCHEMA) {
          const detail = isRecord(parsed.error) ? parsed.error : {};
          return reject(new Error(readString(detail.message) ?? readString(detail.code) ?? "scoutd probe request failed"));
        }
        resolve(parsed as T);
      } catch (cause) {
        reject(new Error(`scoutd probe response was not JSON: ${fallbackMessage(cause)}`));
      }
    }

    function append(chunk: string) {
      response += chunk;
      if (Buffer.byteLength(response, "utf8") > MAX_RESPONSE_BYTES) {
        finish(new Error("scoutd probe response exceeded output limit"));
      }
    }

    function closed(decoder?: TextDecoder) {
      if (!response) return finish(new Error("scoutd probe socket closed without a response"));
      if (decoder) response += decoder.decode();
      finish();
    }

    if (typeof Bun !== "undefined" && Bun.connect) {
      const decoder = new TextDecoder();
      let socketRef: { end(): unknown } | undefined;
      close = () => socketRef?.end();
      void Bun.connect({
        unix: socketPath,
        socket: {
          open(socket) {
            socketRef = socket;
            socket.write(request);
          },
          data(_socket, data) { append(decoder.decode(data, { stream: true })); },
          close() { closed(decoder); },
          error(_socket, error) { finish(error); },
        },
      }).then(socket => { socketRef = socket; }, error => finish(error instanceof Error ? error : new Error(String(error))));
      return;
    }

    const socket = new Socket();
    close = () => {
      socket.removeAllListeners();
      socket.destroy();
    };
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(request));
    socket.on("data", append);
    socket.on("error", finish);
    socket.on("end", () => finish());
    socket.on("close", () => closed());
    socket.connect(socketPath);
  });
}
