/**
 * Hosted and local Workload Authorization Grant (WAG) assertion minter and
 * durable opaque `wl_...` workload ID store for host runtimes and sandbox
 * egress sidecars.
 *
 * Security invariants:
 * - Hosted delegation tokens (`oswid_...`) are read strictly from host env
 *   variables (never inline in config files, never written into sandboxes, and
 *   never echoed in errors or status output).
 * - Hosted assertion requests are pinned strictly to canonical
 *   `https://id.openscout.app/m/m_<24-hex>` URLs with `redirect: "error"` and
 *   bounded response reads.
 * - Agent workload IDs (`wl_<32-hex>`) are persisted with mode `0600` and
 *   immutable once assigned.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  CANONICAL_WORKLOAD_ISSUER_ORIGIN,
  WORKLOAD_GRANT_DEFAULT_TTL_SECONDS,
  WORKLOAD_GRANT_MAX_BYTES,
  WORKLOAD_GRANT_MAX_TTL_SECONDS,
  WorkloadGrantError,
  isPrivateOrLocalHostname,
  isValidJwksUri,
  isValidWorkloadId,
  isValidWorkloadIssuerUrl,
  parseScopeList,
  validateWorkloadSlug,
} from "@openscout/protocol";

import { resolveNodeIdentityHome } from "./node-identity.js";
import { assertTestIsolatedUserData } from "./support-paths.js";
import {
  generateWorkloadId,
  issueWorkloadAuthorizationGrant,
  loadOrCreateWorkloadSigningKeySet,
  type WorkloadSigningKeyStoreOptions,
} from "./workload-grant.js";

export const WORKLOAD_DELEGATION_TOKEN_PREFIX = "oswid_";
export const WORKLOAD_IDS_FILE = "workload-ids.json";

const HOSTED_WAG_ISSUER_PATTERN = /^https:\/\/id\.openscout\.app\/m\/m_[a-f0-9]{24}$/;
const IPV4_LITERAL_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;
const AGENT_ID_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;
const MAX_HOSTED_RESPONSE_BYTES = 32 * 1024;
const DEFAULT_HOSTED_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 10_000;
const LOCK_MAX_ATTEMPTS = 50;

const SAFE_HOSTED_ERROR_CODES = new Set([
  "unauthorized",
  "forbidden",
  "forbidden_origin",
  "invalid_json",
  "invalid_sub",
  "invalid_aud",
  "invalid_ttl",
  "invalid_scope",
  "invalid_nickname",
  "invalid_roles",
  "invalid_claims",
  "subject_not_delegated",
  "audience_not_delegated",
  "scope_not_delegated",
  "signing_key_unavailable",
  "signing_key_decrypt_failed",
  "assertion_too_large",
  "hosted_mesh_disabled",
  "mesh_disabled",
  "method_not_allowed",
  "not_found",
  "database_unavailable",
  "key_encryption_unconfigured",
]);

export type HostedWagConfig = {
  /** Canonical hosted issuer URL: `https://id.openscout.app/m/m_<24-hex>`. */
  hostedIssuer?: string;
  /** Env var name holding the `oswid_...` delegation token (default: `OPENSCOUT_WAG_DELEGATION_TOKEN`). */
  delegationTokenEnv: string;
  /** Resolved `oswid_...` delegation token from host env (never persisted in config). */
  delegationToken?: string;
  /** Validation warning if host config contained an invalid value (fail closed). */
  error?: string;
};

export type HostedWagMintResult = {
  assertion: string;
  issuer: string;
  jwksUri: string;
  kid: string;
  sub: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
  scope?: string;
};

export type RequestHostedWorkloadGrantInput = {
  issuerUrl: string;
  delegationToken: string;
  sub: string;
  aud: string;
  scope?: string;
  ttlSeconds?: number;
  nickname?: string;
  roles?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
};

export type WorkloadGrantMinterMode = "local" | "hosted" | "auto";

export type WorkloadGrantMintCallbackInput = {
  audience: string;
  scope?: string;
  ttlSeconds?: number;
  signal?: AbortSignal;
  leaseId?: string;
  routeId?: string;
};

export type CreateWorkloadGrantMinterOptions = {
  /** Immutable `wl_...` workload subject ID. */
  subject: string;
  /** Mode selection: `"local"`, `"hosted"`, or `"auto"` (default). */
  mode?: WorkloadGrantMinterMode;
  /** Local runtime issuer URL (e.g. `http://127.0.0.1:43110`) for local/tailnet targets. */
  localIssuerUrl?: string;
  /** Allow loopback HTTP for local issuer URLs (default: true). */
  allowLoopbackHttp?: boolean;
  /** Hosted `id.openscout.app/m/<meshPublicId>` issuer URL. */
  hostedIssuerUrl?: string;
  /** Operator-minted `oswid_...` delegation token for hosted assertions. */
  hostedDelegationToken?: string;
  /** Optional location options for the local `workload-signing.json` key store. */
  identityLocation?: WorkloadSigningKeyStoreOptions;
  /** Optional human-readable nickname claim (never used for authorization). */
  nickname?: string;
  /** Optional role hint claims. */
  roles?: string[];
  /** Injectable fetch for hosted assertion requests. */
  fetchImpl?: typeof fetch;
  /** Timeout for hosted assertion requests (ms). */
  timeoutMs?: number;
};

export function isCanonicalHostedWagIssuerUrl(raw: unknown): raw is string {
  return typeof raw === "string" && HOSTED_WAG_ISSUER_PATTERN.test(raw);
}

/**
 * Validate a canonical public HTTPS WAG audience URL eligible for hosted
 * `id.openscout.app` assertions. Rejects non-canonical spellings, non-default
 * ports, single-label hosts, IP literals, private/loopback/tailnet hosts, and
 * all `oscout.net` hosts.
 */
export function isValidHostedWagAudienceUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (!isValidWorkloadIssuerUrl(raw)) return false;
  if (!isValidJwksUri(raw)) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.port !== "") return false;
  const host = url.hostname.toLowerCase();
  if (
    !host
    || !host.includes(".")
    || host.startsWith(".")
    || host.endsWith(".")
    || host.includes(":")
    || IPV4_LITERAL_PATTERN.test(host)
    || isPrivateOrLocalHostname(host)
  ) {
    return false;
  }
  if (
    host === "oscout.net"
    || host.endsWith(".oscout.net")
    || host === "ts.net"
    || host.endsWith(".ts.net")
  ) {
    return false;
  }
  const canonical = `${url.origin}${url.pathname === "/" ? "" : url.pathname}`;
  return canonical === raw;
}

export function defaultOpenScoutConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.OPENSCOUT_HOME?.trim() || join(homedir(), ".openscout");
  return join(base, "config.json");
}

/**
 * Load hosted WAG configuration strictly from the trusted host config file
 * (`~/.openscout/config.json` under `wag`) and host env vars. Never reads
 * inline secret tokens from config files.
 */
export function loadHostedWagConfig(options: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): HostedWagConfig {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultOpenScoutConfigPath(env);
  let rawIssuer: unknown = env.OPENSCOUT_WAG_HOSTED_ISSUER?.trim() || undefined;
  let delegationTokenEnv = "OPENSCOUT_WAG_DELEGATION_TOKEN";

  if (existsSync(configPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(configPath, "utf8"));
    } catch (error) {
      return {
        delegationTokenEnv,
        error: `Failed to parse host config ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const wagSection = (parsed as Record<string, unknown>).wag;
      if (wagSection !== undefined) {
        if (!wagSection || typeof wagSection !== "object" || Array.isArray(wagSection)) {
          return { delegationTokenEnv, error: "Host config 'wag' section must be an object." };
        }
        const wagRecord = wagSection as Record<string, unknown>;
        let tokenEnvError: string | undefined;
        if (wagRecord.delegationTokenEnv !== undefined) {
          if (typeof wagRecord.delegationTokenEnv !== "string" || !ENV_VAR_NAME_PATTERN.test(wagRecord.delegationTokenEnv.trim())) {
            tokenEnvError = "Host config 'wag.delegationTokenEnv' must be a valid env var name.";
          } else {
            delegationTokenEnv = wagRecord.delegationTokenEnv.trim();
          }
        }
        if ("delegationToken" in wagRecord || "token" in wagRecord || "secret" in wagRecord) {
          return {
            delegationTokenEnv,
            error: "Host config 'wag' must not contain inline secrets; use 'delegationTokenEnv' to name an env var.",
          };
        }
        if (tokenEnvError) {
          return { delegationTokenEnv, error: tokenEnvError };
        }
        if (!rawIssuer && typeof wagRecord.hostedIssuer === "string" && wagRecord.hostedIssuer.trim()) {
          rawIssuer = wagRecord.hostedIssuer.trim();
        }
      }
    }
  }

  let hostedIssuer: string | undefined;
  if (rawIssuer !== undefined) {
    if (!isCanonicalHostedWagIssuerUrl(rawIssuer)) {
      return {
        delegationTokenEnv,
        error: `Hosted WAG issuer must be a canonical ${CANONICAL_WORKLOAD_ISSUER_ORIGIN}/m/m_<24-hex> URL.`,
      };
    }
    hostedIssuer = rawIssuer;
  }

  const rawToken = env[delegationTokenEnv]?.trim();
  let delegationToken: string | undefined;
  if (rawToken) {
    if (!rawToken.startsWith(WORKLOAD_DELEGATION_TOKEN_PREFIX)) {
      return {
        hostedIssuer,
        delegationTokenEnv,
        error: `Hosted WAG delegation token in ${delegationTokenEnv} must start with '${WORKLOAD_DELEGATION_TOKEN_PREFIX}'.`,
      };
    }
    delegationToken = rawToken;
  }

  return {
    ...(hostedIssuer ? { hostedIssuer } : {}),
    delegationTokenEnv,
    ...(delegationToken ? { delegationToken } : {}),
  };
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength.trim()) && Number.parseInt(contentLength.trim(), 10) > maxBytes) {
    throw new WorkloadGrantError("malformed_workload_grant", "hosted issuer response exceeds size limit");
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new WorkloadGrantError("malformed_workload_grant", "hosted issuer response exceeds size limit");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new WorkloadGrantError("malformed_workload_grant", "hosted issuer response exceeds size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Request a short-lived ES256 `oauth-wag+jwt` from the hosted Workload
 * Identity Provider (`https://id.openscout.app/m/<meshPublicId>/v1/assertions`).
 */
export async function requestHostedWorkloadGrant(
  input: RequestHostedWorkloadGrantInput,
): Promise<HostedWagMintResult> {
  if (!isCanonicalHostedWagIssuerUrl(input.issuerUrl)) {
    throw new WorkloadGrantError(
      "invalid_issuer",
      `hosted issuer URL must match ${CANONICAL_WORKLOAD_ISSUER_ORIGIN}/m/m_<24-hex>`,
    );
  }
  if (!input.delegationToken || !input.delegationToken.startsWith(WORKLOAD_DELEGATION_TOKEN_PREFIX)) {
    throw new WorkloadGrantError(
      "malformed_workload_grant",
      "hosted WAG assertion request requires an oswid_... signing delegation token",
    );
  }
  if (!isValidWorkloadId(input.sub)) {
    throw new WorkloadGrantError("malformed_workload_grant", "sub must be an opaque immutable wl_... workload ID");
  }
  if (!isValidHostedWagAudienceUrl(input.aud)) {
    throw new WorkloadGrantError(
      "invalid_audience",
      "aud must be a canonical public HTTPS URL (oscout.net, non-default ports, single-label hosts, and IP literals are forbidden)",
    );
  }

  let normalizedScope: string | undefined;
  if (input.scope !== undefined) {
    const tokens = parseScopeList(input.scope);
    if (tokens.length === 0) {
      throw new WorkloadGrantError("malformed_workload_grant", "scope must not be empty when specified");
    }
    normalizedScope = tokens.join(" ");
  }

  const ttlSeconds = input.ttlSeconds ?? WORKLOAD_GRANT_DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > WORKLOAD_GRANT_MAX_TTL_SECONDS) {
    throw new WorkloadGrantError(
      "workload_grant_lifetime",
      `ttlSeconds must be an integer between 1 and ${WORKLOAD_GRANT_MAX_TTL_SECONDS}`,
    );
  }

  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_HOSTED_TIMEOUT_MS;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(input.signal?.reason ?? new Error("aborted"));
  if (input.signal) {
    if (input.signal.aborted) {
      controller.abort(input.signal.reason ?? new Error("aborted"));
    } else {
      input.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("hosted WAG mint timed out"));
  }, timeoutMs);

  let response: Response;
  let bodyText: string;
  try {
    response = await fetchFn(`${input.issuerUrl}/v1/assertions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.delegationToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        sub: input.sub,
        aud: input.aud,
        ttlSeconds,
        ...(normalizedScope ? { scope: normalizedScope } : {}),
        ...(input.nickname ? { nickname: input.nickname } : {}),
        ...(input.roles && input.roles.length > 0 ? { roles: input.roles } : {}),
      }),
      redirect: "error",
      signal: controller.signal,
    });
    bodyText = await readBoundedResponseText(response, MAX_HOSTED_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof WorkloadGrantError) throw error;
    const reason = timedOut
      ? "hosted WAG assertion request timed out"
      : input.signal?.aborted || controller.signal.aborted
        ? "hosted WAG assertion request aborted"
        : "hosted WAG assertion transport error";
    throw new WorkloadGrantError("malformed_workload_grant", reason);
  } finally {
    clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener("abort", onParentAbort);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new WorkloadGrantError(
      "malformed_workload_grant",
      `hosted WAG issuer returned non-JSON response (HTTP ${response.status})`,
    );
  }

  if (!response.ok) {
    const rawCode =
      parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).error === "string"
        ? (parsed as Record<string, unknown>).error as string
        : "";
    const safeCode = SAFE_HOSTED_ERROR_CODES.has(rawCode) ? rawCode : "refused";
    throw new WorkloadGrantError(
      "malformed_workload_grant",
      `hosted WAG issuer refused assertion (HTTP ${response.status}: ${safeCode})`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorkloadGrantError("malformed_workload_grant", "hosted WAG issuer returned invalid payload");
  }
  const record = parsed as Record<string, unknown>;
  const assertion = typeof record.assertion === "string" ? record.assertion : "";
  if (!assertion || assertion.length > WORKLOAD_GRANT_MAX_BYTES || assertion.split(".").length !== 3) {
    throw new WorkloadGrantError("malformed_workload_grant", "hosted WAG issuer returned malformed JWT assertion");
  }
  if (record.issuer !== input.issuerUrl) {
    throw new WorkloadGrantError("invalid_issuer", "hosted WAG response issuer mismatch");
  }
  if (
    typeof record.kid !== "string"
    || typeof record.jti !== "string"
    || typeof record.iat !== "number"
    || typeof record.exp !== "number"
  ) {
    throw new WorkloadGrantError("malformed_workload_grant", "hosted WAG response missing required metadata fields");
  }

  return {
    assertion,
    issuer: input.issuerUrl,
    jwksUri: typeof record.jwks_uri === "string" ? record.jwks_uri : `${input.issuerUrl}/.well-known/jwks.json`,
    kid: record.kid,
    sub: typeof record.sub === "string" ? record.sub : input.sub,
    aud: typeof record.aud === "string" ? record.aud : input.aud,
    iat: record.iat,
    exp: record.exp,
    jti: record.jti,
    ...(typeof record.scope === "string" ? { scope: record.scope } : {}),
  };
}

/**
 * Create a unified WAG assertion minter callback compatible with
 * `SandboxEgressSidecar`'s `mintWorkloadGrant` option.
 */
export function createWorkloadGrantMinter(
  options: CreateWorkloadGrantMinterOptions,
): (req: WorkloadGrantMintCallbackInput) => Promise<string> {
  if (!isValidWorkloadId(options.subject)) {
    throw new WorkloadGrantError("malformed_workload_grant", "WAG minter subject must be an opaque wl_... workload ID");
  }
  const mode: WorkloadGrantMinterMode = options.mode ?? "auto";
  const allowLoopbackHttp = options.allowLoopbackHttp ?? true;

  return async (req) => {
    if (req.signal?.aborted) {
      throw new WorkloadGrantError("malformed_workload_grant", "WAG mint request was aborted");
    }
    const useHosted =
      mode === "hosted"
      || (
        mode === "auto"
        && Boolean(options.hostedIssuerUrl)
        && Boolean(options.hostedDelegationToken)
        && isValidHostedWagAudienceUrl(req.audience)
      );

    if (useHosted) {
      if (!options.hostedIssuerUrl || !options.hostedDelegationToken) {
        throw new WorkloadGrantError(
          "invalid_issuer",
          "hosted WAG minting requires both hostedIssuerUrl and hostedDelegationToken",
        );
      }
      const res = await requestHostedWorkloadGrant({
        issuerUrl: options.hostedIssuerUrl,
        delegationToken: options.hostedDelegationToken,
        sub: options.subject,
        aud: req.audience,
        scope: req.scope,
        ttlSeconds: req.ttlSeconds,
        nickname: options.nickname,
        roles: options.roles,
        timeoutMs: options.timeoutMs,
        signal: req.signal,
        fetchImpl: options.fetchImpl,
      });
      return res.assertion;
    }

    if (!options.localIssuerUrl) {
      throw new WorkloadGrantError(
        "invalid_issuer",
        "no local or hosted WAG issuer is configured for this audience",
      );
    }
    const keySet = loadOrCreateWorkloadSigningKeySet(options.identityLocation);
    const issued = issueWorkloadAuthorizationGrant({
      keySet,
      issuer: options.localIssuerUrl,
      subject: options.subject,
      audience: req.audience,
      scope: req.scope,
      ttlSeconds: req.ttlSeconds,
      nickname: options.nickname,
      roles: options.roles,
      allowLoopbackHttp,
    });
    return issued.assertion;
  };
}

// ---------------------------------------------------------------------------
// Durable opaque agent -> wl_... workload ID map (0600, immutable)
// ---------------------------------------------------------------------------

export function resolveWorkloadIdsPath(options: WorkloadSigningKeyStoreOptions = {}): string {
  const directory = options.directory ?? resolveNodeIdentityHome(options).directory;
  return join(directory, WORKLOAD_IDS_FILE);
}

function assertPrivateFilePermissions(filePath: string, stats: Stats): void {
  if (process.platform === "win32") return;
  const mode = stats.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`Refusing insecure workload IDs file ${filePath} (mode 0${mode.toString(8)}; expected 0600).`);
  }
}

function withWorkloadIdsLock<T>(filePath: string, fn: () => T): T {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const lockPath = `${filePath}.lock`;
  let lockFd: number | null = null;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      lockFd = openSync(lockPath, "wx", 0o600);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  if (lockFd === null) {
    throw new Error(`Timed out acquiring lock for ${filePath}`);
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(lockFd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

type WorkloadIdsStoreMaps = {
  agents: Record<string, string>;
  workloads: Record<string, string>;
};

function readWorkloadIdStoreUnlocked(filePath: string): WorkloadIdsStoreMaps {
  const agentsResult = Object.create(null) as Record<string, string>;
  const workloadsResult = Object.create(null) as Record<string, string>;
  if (!existsSync(filePath)) return { agents: agentsResult, workloads: workloadsResult };
  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Refusing non-regular workload IDs file ${filePath}.`);
  }
  const fd = openSync(filePath, "r");
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular workload IDs file ${filePath}.`);
    }
    assertPrivateFilePermissions(filePath, st);
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid workload IDs store in ${filePath}.`);
  }
  const record = parsed as Record<string, unknown>;
  const agents = record.agents;
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) {
    throw new Error(`Invalid workload IDs map in ${filePath}.`);
  }
  for (const [agentKey, wlId] of Object.entries(agents as Record<string, unknown>)) {
    if (!AGENT_ID_PATTERN.test(agentKey) || !isValidWorkloadId(wlId)) {
      throw new Error(`Corrupt agent workload ID entry for '${agentKey}' in ${filePath}.`);
    }
    Object.defineProperty(agentsResult, agentKey, {
      value: wlId,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const workloads = record.workloads;
  if (workloads !== undefined) {
    if (!workloads || typeof workloads !== "object" || Array.isArray(workloads)) {
      throw new Error(`Invalid logical workloads ID map in ${filePath}.`);
    }
    for (const [workloadSlug, wlId] of Object.entries(workloads as Record<string, unknown>)) {
      if (!validateWorkloadSlug(workloadSlug) || !isValidWorkloadId(wlId)) {
        throw new Error(`Corrupt logical workload ID entry for '${workloadSlug}' in ${filePath}.`);
      }
      Object.defineProperty(workloadsResult, workloadSlug, {
        value: wlId,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return { agents: agentsResult, workloads: workloadsResult };
}

function writeWorkloadIdStoreUnlocked(filePath: string, store: WorkloadIdsStoreMaps): void {
  const payload = JSON.stringify(
    {
      version: 1,
      agents: store.agents,
      ...(Object.keys(store.workloads).length > 0 ? { workloads: store.workloads } : {}),
    },
    null,
    2,
  ) + "\n";
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeSync(fd, payload, undefined, "utf8");
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // ignore if chmod not supported
      }
    }
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

/** Read the persisted legacy agent -> opaque `wl_...` workload ID map without mutating disk. */
export function readAgentWorkloadIds(options: WorkloadSigningKeyStoreOptions = {}): Record<string, string> {
  const filePath = resolveWorkloadIdsPath(options);
  return readWorkloadIdStoreUnlocked(filePath).agents;
}

/** Read the persisted logical workload slug -> opaque `wl_...` workload ID map without mutating disk. */
export function readWorkloadSubjectIds(options: WorkloadSigningKeyStoreOptions = {}): Record<string, string> {
  const filePath = resolveWorkloadIdsPath(options);
  return readWorkloadIdStoreUnlocked(filePath).workloads;
}

/**
 * Return the immutable opaque `wl_...` workload ID for `agentId`, creating and
 * persisting a new one (mode `0600`) on first call. Never reassigns an existing
 * workload ID.
 */
export function resolveOrCreateAgentWorkloadId(
  agentId: string,
  options: WorkloadSigningKeyStoreOptions = {},
): { agentId: string; workloadId: string; created: boolean } {
  const trimmed = agentId.trim();
  if (!AGENT_ID_PATTERN.test(trimmed)) {
    throw new WorkloadGrantError("malformed_workload_grant", `Invalid agent identifier '${agentId}' for workload ID.`);
  }
  const filePath = resolveWorkloadIdsPath(options);
  if (!options.directory && !options.supportDirectory) {
    assertTestIsolatedUserData("create workload IDs store", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  return withWorkloadIdsLock(filePath, () => {
    const store = readWorkloadIdStoreUnlocked(filePath);
    if (Object.prototype.hasOwnProperty.call(store.agents, trimmed) && typeof store.agents[trimmed] === "string") {
      return { agentId: trimmed, workloadId: store.agents[trimmed]!, created: false };
    }
    const workloadId = generateWorkloadId();
    Object.defineProperty(store.agents, trimmed, {
      value: workloadId,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    writeWorkloadIdStoreUnlocked(filePath, store);
    return { agentId: trimmed, workloadId, created: true };
  });
}

/**
 * Return the immutable opaque `wl_...` workload ID for a logical workload slug,
 * stored in its own `workloads` map (separate from legacy `agents`) so logical
 * workloads can never collide with or impersonate legacy agent entries, and
 * full 128-character slugs round-trip cleanly.
 */
export function resolveOrCreateWorkloadSubjectId(
  workloadSlug: string,
  options: WorkloadSigningKeyStoreOptions = {},
): { workload: string; workloadId: string; created: boolean } {
  const trimmed = workloadSlug.trim();
  if (!validateWorkloadSlug(trimmed)) {
    throw new WorkloadGrantError("malformed_workload_grant", `Invalid workload slug '${workloadSlug}' for workload ID.`);
  }
  const filePath = resolveWorkloadIdsPath(options);
  if (!options.directory && !options.supportDirectory) {
    assertTestIsolatedUserData("create workload IDs store", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  return withWorkloadIdsLock(filePath, () => {
    const store = readWorkloadIdStoreUnlocked(filePath);
    if (Object.prototype.hasOwnProperty.call(store.workloads, trimmed) && typeof store.workloads[trimmed] === "string") {
      return { workload: trimmed, workloadId: store.workloads[trimmed]!, created: false };
    }
    const workloadId = generateWorkloadId();
    Object.defineProperty(store.workloads, trimmed, {
      value: workloadId,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    writeWorkloadIdStoreUnlocked(filePath, store);
    return { workload: trimmed, workloadId, created: true };
  });
}
