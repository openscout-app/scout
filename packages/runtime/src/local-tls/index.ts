import { lookup as dnsLookup } from "node:dns/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL } from "@openscout/protocol";

import { resolveOpenScoutSupportPaths } from "../support-paths.js";
import { X509Certificate } from "../x509.js";
import {
  extractLeafCertificatePem,
  issueAcmeDns01Certificate,
  LETS_ENCRYPT_PRODUCTION_DIRECTORY,
  LETS_ENCRYPT_STAGING_DIRECTORY,
  type AcmeDns01Solver,
} from "./acme.js";

export * from "./acme.js";

export const LOCAL_TLS_DOMAIN_SUFFIX = "local.oscout.net";
export const LOCAL_TLS_RENEWAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;

export type LocalTlsStateRecord = {
  version: 1;
  slug: string;
  hostname: string;
  ipv4: string;
  rendezvousUrl: string;
  acmeDirectoryUrl: string;
  staging: boolean;
  issuedAt: string;
  notBefore: string;
  notAfter: string;
};

export type LocalTlsPaths = {
  directory: string;
  stateFile: string;
  accountKeyFile: string;
  keyFile: string;
  certFile: string;
};

export type LocalTlsClaimResponse = {
  slug: string;
  hostname: string;
  ipv4: string;
  created?: boolean;
};

export type LocalTlsStatusReport = {
  configured: boolean;
  valid: boolean;
  needsRenewal: boolean;
  slug?: string;
  hostname?: string;
  ipv4?: string;
  url?: string;
  staging?: boolean;
  issuedAt?: string;
  notBefore?: string;
  notAfter?: string;
  daysRemaining?: number;
  certPath: string;
  keyPath: string;
  dnsCheck?: {
    ok: boolean;
    resolvedAddress?: string;
    detail: string;
  };
};

export function resolveLocalTlsPaths(supportDirectory?: string): LocalTlsPaths {
  const base = supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory;
  const directory = join(base, "local-tls");
  return {
    directory,
    stateFile: join(directory, "state.json"),
    accountKeyFile: join(directory, "account.key.pem"),
    keyFile: join(directory, "key.pem"),
    certFile: join(directory, "cert.pem"),
  };
}

/**
 * Allows only loopback (127.0.0.1), RFC1918 private LAN, or Tailscale CGNAT
 * (100.64.0.0/10) IPv4 addresses. Public IPv4 addresses are rejected so
 * `*.local.oscout.net` can never be pointed at public internet hosts.
 */
export function isAllowedLocalTlsIp(value: string): boolean {
  const trimmed = value.trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(trimmed);
  if (!match) return false;
  const parts = match.slice(1).map((octet) => Number(octet));
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 127 && parts[1] === 0 && parts[2] === 0 && parts[3] === 1) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function writeAtomic(filePath: string, content: string, mode: number): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore on unsupported fs */ }
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode });
  try { chmodSync(tmp, mode); } catch { /* ignore */ }
  renameSync(tmp, filePath);
}

export function readLocalTlsState(paths: LocalTlsPaths = resolveLocalTlsPaths()): LocalTlsStateRecord | null {
  if (!existsSync(paths.stateFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(paths.stateFile, "utf8")) as Partial<LocalTlsStateRecord>;
    if (parsed.version !== 1 || !parsed.slug || !parsed.hostname || !parsed.ipv4) return null;
    return parsed as LocalTlsStateRecord;
  } catch {
    return null;
  }
}

export function resolveLocalTlsRendezvousAuth(
  env: Record<string, string | undefined> = process.env,
  supportDirectory?: string,
): { rendezvousUrl: string; bearerToken: string | null; source: string } {
  const rendezvousUrl = (env.OPENSCOUT_MESH_RENDEZVOUS_URL?.trim() || DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL).replace(/\/+$/, "");
  const explicitSession = env.OPENSCOUT_MESH_RENDEZVOUS_SESSION?.trim();
  if (explicitSession) return { rendezvousUrl, bearerToken: explicitSession, source: "OPENSCOUT_MESH_RENDEZVOUS_SESSION" };
  const explicitToken = env.OPENSCOUT_MESH_RENDEZVOUS_TOKEN?.trim();
  if (explicitToken) return { rendezvousUrl, bearerToken: explicitToken, source: "OPENSCOUT_MESH_RENDEZVOUS_TOKEN" };

  const support = supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory;
  const bridgeConfigPath = join(support, "mesh-bridge.json");
  if (existsSync(bridgeConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(bridgeConfigPath, "utf8")) as { credential?: string; token?: string };
      const cred = parsed.credential?.trim() || parsed.token?.trim();
      if (cred) return { rendezvousUrl, bearerToken: cred, source: "mesh-bridge.json" };
    } catch {
      // Ignore unreadable bridge config; caller handles missing credential.
    }
  }
  return { rendezvousUrl, bearerToken: null, source: "none" };
}

export interface LocalTlsFrontDoorClient {
  claim(input: { nodeId: string; ipv4: string }): Promise<LocalTlsClaimResponse>;
  presentDns01(input: { slug: string; token: string }): Promise<{ fqdn: string; recordId?: string }>;
  cleanupDns01(input: { slug: string; recordId?: string }): Promise<void>;
  releaseHost(slug: string): Promise<void>;
}

export function createFrontDoorLocalTlsClient(options: {
  baseUrl: string;
  bearerToken: string;
  fetchImpl?: typeof fetch;
}): LocalTlsFrontDoorClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers = {
    authorization: `Bearer ${options.bearerToken}`,
    "content-type": "application/json",
    accept: "application/json",
  };

  async function requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* raw text */ }
    if (!res.ok) {
      const detail = typeof parsed.detail === "string"
        ? parsed.detail
        : typeof parsed.error === "string"
          ? parsed.error
          : text || `HTTP ${res.status}`;
      throw new Error(`Local TLS front-door ${method} ${path} failed (${res.status}): ${detail}`);
    }
    return parsed as T;
  }

  return {
    claim: (input) => requestJson<LocalTlsClaimResponse>("POST", "/v1/local-tls/claim", input),
    presentDns01: (input) => requestJson<{ fqdn: string; recordId?: string }>("POST", "/v1/local-tls/dns01", input),
    cleanupDns01: async (input) => {
      await requestJson("DELETE", "/v1/local-tls/dns01", input);
    },
    releaseHost: async (slug) => {
      await requestJson("DELETE", `/v1/local-tls/hosts/${encodeURIComponent(slug)}`);
    },
  };
}

export async function inspectLocalTlsStatus(options: {
  supportDirectory?: string;
  webPort?: number;
  checkDns?: boolean;
  now?: () => number;
  lookupImpl?: (hostname: string) => Promise<{ address: string }>;
} = {}): Promise<LocalTlsStatusReport> {
  const paths = resolveLocalTlsPaths(options.supportDirectory);
  const state = readLocalTlsState(paths);
  const nowMs = (options.now ?? (() => Date.now()))();
  const webPort = options.webPort ?? 43120;

  if (!state || !existsSync(paths.certFile) || !existsSync(paths.keyFile)) {
    return {
      configured: false,
      valid: false,
      needsRenewal: false,
      certPath: paths.certFile,
      keyPath: paths.keyFile,
    };
  }

  let notBefore = state.notBefore;
  let notAfter = state.notAfter;
  let valid = false;
  let daysRemaining = 0;

  try {
    const leafPem = extractLeafCertificatePem(readFileSync(paths.certFile, "utf8"));
    const cert = new X509Certificate(leafPem);
    notBefore = cert.notBefore.toISOString();
    notAfter = cert.notAfter.toISOString();
    const remainingMs = cert.notAfter.getTime() - nowMs;
    daysRemaining = Math.max(0, Math.floor(remainingMs / (24 * 60 * 60 * 1_000)));
    valid = cert.notBefore.getTime() <= nowMs && remainingMs > 0;
  } catch {
    valid = false;
  }

  const remainingMs = Date.parse(notAfter) - nowMs;
  const needsRenewal = !valid || !Number.isFinite(remainingMs) || remainingMs < LOCAL_TLS_RENEWAL_WINDOW_MS;
  const portSuffix = webPort === 443 ? "" : `:${webPort}`;

  let dnsCheck: LocalTlsStatusReport["dnsCheck"];
  if (options.checkDns) {
    const lookupFn = options.lookupImpl ?? ((host: string) => dnsLookup(host, { family: 4 }));
    try {
      const resolved = await lookupFn(state.hostname);
      const matches = resolved.address === state.ipv4;
      dnsCheck = {
        ok: matches,
        resolvedAddress: resolved.address,
        detail: matches
          ? `${state.hostname} resolves to ${resolved.address}.`
          : `${state.hostname} resolved to ${resolved.address} instead of ${state.ipv4}.`,
      };
    } catch (error) {
      dnsCheck = {
        ok: false,
        detail: `DNS lookup failed for ${state.hostname} (${(error as Error).message}). Your router or DNS resolver may block private-IP answers (DNS rebinding protection); http://127.0.0.1:${webPort} remains available as a local fallback.`,
      };
    }
  }

  return {
    configured: true,
    valid,
    needsRenewal,
    slug: state.slug,
    hostname: state.hostname,
    ipv4: state.ipv4,
    url: `https://${state.hostname}${portSuffix}`,
    staging: state.staging,
    issuedAt: state.issuedAt,
    notBefore,
    notAfter,
    daysRemaining,
    certPath: paths.certFile,
    keyPath: paths.keyFile,
    ...(dnsCheck ? { dnsCheck } : {}),
  };
}

export async function provisionLocalTlsCertificate(options: {
  nodeId: string;
  ipv4?: string;
  supportDirectory?: string;
  rendezvousUrl?: string;
  bearerToken?: string;
  staging?: boolean;
  acmeDirectoryUrl?: string;
  force?: boolean;
  dryRun?: boolean;
  webPort?: number;
  client?: LocalTlsFrontDoorClient;
  waitForPropagation?: AcmeDns01Solver["waitForPropagation"];
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<{
  action: "provisioned" | "renewed" | "unchanged" | "dry_run";
  slug?: string;
  hostname?: string;
  ipv4: string;
  url?: string;
  certPath: string;
  keyPath: string;
  notAfter?: string;
  daysRemaining?: number;
  staging: boolean;
}> {
  const ipv4 = (options.ipv4 ?? "127.0.0.1").trim();
  if (!isAllowedLocalTlsIp(ipv4)) {
    throw new Error(`IPv4 address ${ipv4} is not allowed for local TLS. Use 127.0.0.1, an RFC1918 LAN IP, or a Tailscale 100.64.0.0/10 IP.`);
  }

  const paths = resolveLocalTlsPaths(options.supportDirectory);
  const staging = Boolean(options.staging);
  const acmeDirectoryUrl = options.acmeDirectoryUrl
    ?? (staging ? LETS_ENCRYPT_STAGING_DIRECTORY : LETS_ENCRYPT_PRODUCTION_DIRECTORY);
  const webPort = options.webPort ?? 43120;
  const portSuffix = webPort === 443 ? "" : `:${webPort}`;

  const existing = await inspectLocalTlsStatus({
    supportDirectory: options.supportDirectory,
    webPort,
    now: options.now,
  });

  if (
    !options.force
    && existing.configured
    && existing.valid
    && !existing.needsRenewal
    && existing.ipv4 === ipv4
    && Boolean(existing.staging) === staging
  ) {
    return {
      action: "unchanged",
      slug: existing.slug,
      hostname: existing.hostname,
      ipv4,
      url: existing.url,
      certPath: paths.certFile,
      keyPath: paths.keyFile,
      notAfter: existing.notAfter,
      daysRemaining: existing.daysRemaining,
      staging,
    };
  }

  if (options.dryRun) {
    return {
      action: "dry_run",
      slug: existing.slug,
      hostname: existing.hostname ?? `<opaque-slug>.${LOCAL_TLS_DOMAIN_SUFFIX}`,
      ipv4,
      url: existing.hostname ? `https://${existing.hostname}${portSuffix}` : `https://<opaque-slug>.${LOCAL_TLS_DOMAIN_SUFFIX}${portSuffix}`,
      certPath: paths.certFile,
      keyPath: paths.keyFile,
      staging,
    };
  }

  let client = options.client;
  const rendezvousUrl = (options.rendezvousUrl ?? DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL).replace(/\/+$/, "");
  if (!client) {
    const auth = options.bearerToken
      ? { rendezvousUrl, bearerToken: options.bearerToken }
      : resolveLocalTlsRendezvousAuth(process.env, options.supportDirectory);
    if (!auth.bearerToken) {
      throw new Error(
        "No OpenScout host or session credential found. Connect this host with `scout mesh bridge connect` or set OPENSCOUT_MESH_RENDEZVOUS_SESSION before running `scout server tls provision`.",
      );
    }
    client = createFrontDoorLocalTlsClient({
      baseUrl: options.rendezvousUrl ?? auth.rendezvousUrl,
      bearerToken: auth.bearerToken,
      fetchImpl: options.fetchImpl,
    });
  }

  const claim = await client.claim({ nodeId: options.nodeId, ipv4 });
  const existingAccountKey = existsSync(paths.accountKeyFile)
    ? readFileSync(paths.accountKeyFile, "utf8")
    : undefined;
  const existingPrivateKey = existsSync(paths.keyFile)
    ? readFileSync(paths.keyFile, "utf8")
    : undefined;

  const solver: AcmeDns01Solver = {
    async present({ token }) {
      const res = await client.presentDns01({ slug: claim.slug, token });
      return { cleanupId: res.recordId };
    },
    async cleanup({ cleanupId }) {
      await client.cleanupDns01({ slug: claim.slug, recordId: cleanupId });
    },
    ...(options.waitForPropagation ? { waitForPropagation: options.waitForPropagation } : {}),
  };

  const issued = await issueAcmeDns01Certificate({
    domains: [claim.hostname],
    solver,
    directoryUrl: acmeDirectoryUrl,
    accountKeyPem: existingAccountKey,
    privateKeyPem: existingPrivateKey,
    pollIntervalMs: options.pollIntervalMs,
    pollTimeoutMs: options.pollTimeoutMs,
    fetchImpl: options.fetchImpl,
  });

  const nowMs = (options.now ?? (() => Date.now()))();
  const stateRecord: LocalTlsStateRecord = {
    version: 1,
    slug: claim.slug,
    hostname: claim.hostname,
    ipv4: claim.ipv4,
    rendezvousUrl,
    acmeDirectoryUrl,
    staging,
    issuedAt: new Date(nowMs).toISOString(),
    notBefore: issued.notBefore,
    notAfter: issued.notAfter,
  };

  writeAtomic(paths.accountKeyFile, issued.accountKeyPem, 0o600);
  writeAtomic(paths.keyFile, issued.privateKeyPem, 0o600);
  writeAtomic(paths.certFile, issued.certificatePem, 0o644);
  writeAtomic(paths.stateFile, JSON.stringify(stateRecord, null, 2) + "\n", 0o600);

  const daysRemaining = Math.max(0, Math.floor((Date.parse(issued.notAfter) - nowMs) / (24 * 60 * 60 * 1_000)));
  return {
    action: existing.configured ? "renewed" : "provisioned",
    slug: claim.slug,
    hostname: claim.hostname,
    ipv4: claim.ipv4,
    url: `https://${claim.hostname}${portSuffix}`,
    certPath: paths.certFile,
    keyPath: paths.keyFile,
    notAfter: issued.notAfter,
    daysRemaining,
    staging,
  };
}

export async function revokeLocalTlsHost(options: {
  supportDirectory?: string;
  rendezvousUrl?: string;
  bearerToken?: string;
  client?: LocalTlsFrontDoorClient;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ released: boolean; slug?: string; hostname?: string }> {
  const paths = resolveLocalTlsPaths(options.supportDirectory);
  const state = readLocalTlsState(paths);
  if (!state) {
    return { released: false };
  }

  let client = options.client;
  if (!client) {
    const auth = options.bearerToken
      ? { rendezvousUrl: options.rendezvousUrl ?? state.rendezvousUrl, bearerToken: options.bearerToken }
      : resolveLocalTlsRendezvousAuth(process.env, options.supportDirectory);
    if (auth.bearerToken) {
      client = createFrontDoorLocalTlsClient({
        baseUrl: options.rendezvousUrl ?? state.rendezvousUrl ?? auth.rendezvousUrl,
        bearerToken: auth.bearerToken,
        fetchImpl: options.fetchImpl,
      });
    }
  }

  if (client) {
    await client.releaseHost(state.slug);
  }
  for (const file of [paths.certFile, paths.keyFile, paths.stateFile]) {
    if (existsSync(file)) rmSync(file, { force: true });
  }
  return { released: true, slug: state.slug, hostname: state.hostname };
}
