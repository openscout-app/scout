/**
 * Scout Hub state on this host, under <OPENSCOUT_HOME>/hub:
 *   config.json    inbox URL and the read and write tokens (0600)
 *   identity.json  this runtime's X25519 key pair (0600)
 *   claude/projects/<label>/…  mirrored cloud transcripts, read by the Claude source
 *   managed-agents/<label>/…   mirrored Managed Agents sessions, read by their own source
 *   codex-cloud/<label>/…      mirrored Codex Cloud tasks, read by their own source
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveOpenScoutHome } from "../support-paths.js";
import {
  generateHubKeyPair,
  generateHubPqKeyPair,
  HUB_MLKEM768_PUBLIC_KEY_BYTES,
  HUB_MLKEM768_SECRET_KEY_BYTES,
  publicKeyFromPrivate,
  type HubKeyPair,
} from "./seal.js";

export type HubConfig = {
  v: 1;
  /** Base URL of the inbox, without a trailing slash. */
  inbox: string;
  /** Lets the runtime list, fetch and delete chunks. Stays on this host. */
  readToken: string;
  /** Lets a reporter add chunks and nothing else. Goes into repos. */
  writeToken: string;
  createdAt: string;
};

export function resolveHubHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENSCOUT_HUB_HOME?.trim() || join(resolveOpenScoutHome(), "hub");
}

export function resolveHubClaudeMirrorRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT?.trim() || join(resolveHubHome(env), "claude", "projects");
}

export function resolveManagedAgentsMirrorRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENSCOUT_HUB_MANAGED_AGENTS_MIRROR_ROOT?.trim() || join(resolveHubHome(env), "managed-agents");
}

export function resolveCodexCloudMirrorRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENSCOUT_HUB_CODEX_CLOUD_MIRROR_ROOT?.trim() || join(resolveHubHome(env), "codex-cloud");
}

/** Sidecar beside each mirrored Codex Cloud task: what Scout shows for it. */
export type CodexCloudSessionMeta = {
  id: string;
  title: string | null;
  status: string;
  url: string | null;
  environmentId: string | null;
  environmentLabel: string | null;
  branch: string | null;
  model?: string | null;
  origin?: "scout" | "external";
  summary: string | null;
  filesChanged: number | null;
  linesAdded: number | null;
  linesRemoved: number | null;
  createdAt: string;
  updatedAt: string;
};

/** Sidecar beside each mirrored Managed Agents session: what Scout shows for it. */
export type ManagedAgentsSessionMeta = {
  id: string;
  title: string | null;
  status: string;
  agent: { id: string; name: string; version: number } | null;
  origin?: "scout" | "external";
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
};

function writePrivateJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function ensureHubHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
}

export function normalizeInboxUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost"))) {
    throw new Error("The inbox URL must be https (http is allowed only for localhost).");
  }
  return url.toString().replace(/\/+$/u, "");
}

export function newHubToken(prefix: "shr" | "shw"): string {
  return `${prefix}_${randomBytes(24).toString("base64url")}`;
}

export function loadHubConfig(home = resolveHubHome()): HubConfig | null {
  const path = join(home, "config.json");
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<HubConfig>;
  if (typeof parsed.inbox !== "string" || typeof parsed.readToken !== "string" || typeof parsed.writeToken !== "string") {
    throw new Error(`${path} is missing inbox, readToken or writeToken`);
  }
  return { v: 1, inbox: parsed.inbox, readToken: parsed.readToken, writeToken: parsed.writeToken, createdAt: parsed.createdAt ?? "" };
}

export function saveHubConfig(config: HubConfig, home = resolveHubHome()): void {
  ensureHubHome(home);
  writePrivateJson(join(home, "config.json"), config);
}

/** This runtime's key pair, created on first use and upgraded in-place with ML-KEM-768 keys. */
export function loadOrCreateHubIdentity(home = resolveHubHome()): HubKeyPair {
  const existing = loadHubIdentity(home);
  if (existing) {
    if (existing.pqPublicKey && existing.pqSecretKey) return existing;
    // Upgrade v1 X25519-only identity in place without rotating the X25519 key.
    const path = join(home, "identity.json");
    let createdAt = new Date().toISOString();
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { createdAt?: unknown };
      if (typeof parsed.createdAt === "string" && parsed.createdAt) createdAt = parsed.createdAt;
    } catch { /* keep fresh timestamp */ }
    const pq = generateHubPqKeyPair();
    const upgraded: HubKeyPair = {
      publicKey: existing.publicKey,
      privateKey: existing.privateKey,
      pqPublicKey: pq.pqPublicKey,
      pqSecretKey: pq.pqSecretKey,
    };
    writePrivateJson(path, {
      v: 2,
      publicKey: Buffer.from(upgraded.publicKey).toString("base64url"),
      privateKey: Buffer.from(upgraded.privateKey).toString("base64url"),
      pqAlgorithm: "ml-kem-768",
      pqPublicKey: Buffer.from(pq.pqPublicKey).toString("base64url"),
      pqSecretKey: Buffer.from(pq.pqSecretKey).toString("base64url"),
      createdAt,
    });
    return upgraded;
  }
  ensureHubHome(home);
  const keys = generateHubKeyPair();
  writePrivateJson(join(home, "identity.json"), {
    v: 2,
    publicKey: Buffer.from(keys.publicKey).toString("base64url"),
    privateKey: Buffer.from(keys.privateKey).toString("base64url"),
    pqAlgorithm: "ml-kem-768",
    pqPublicKey: Buffer.from(keys.pqPublicKey!).toString("base64url"),
    pqSecretKey: Buffer.from(keys.pqSecretKey!).toString("base64url"),
    createdAt: new Date().toISOString(),
  });
  return keys;
}

export function loadHubIdentity(home = resolveHubHome()): HubKeyPair | null {
  const path = join(home, "identity.json");
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, "utf8")) as {
    privateKey?: string;
    pqPublicKey?: string;
    pqSecretKey?: string;
  };
  const privateKey = Uint8Array.from(Buffer.from(String(parsed.privateKey ?? ""), "base64url"));
  if (privateKey.length !== 32) throw new Error(`${path} does not hold a 32-byte private key`);
  const identity: HubKeyPair = { privateKey, publicKey: publicKeyFromPrivate(privateKey) };
  if (typeof parsed.pqPublicKey === "string" || typeof parsed.pqSecretKey === "string") {
    const pqPublicKey = Uint8Array.from(Buffer.from(String(parsed.pqPublicKey ?? ""), "base64url"));
    const pqSecretKey = Uint8Array.from(Buffer.from(String(parsed.pqSecretKey ?? ""), "base64url"));
    if (pqPublicKey.length !== HUB_MLKEM768_PUBLIC_KEY_BYTES || pqSecretKey.length !== HUB_MLKEM768_SECRET_KEY_BYTES) {
      throw new Error(`${path} holds an invalid ML-KEM-768 key pair`);
    }
    identity.pqPublicKey = pqPublicKey;
    identity.pqSecretKey = pqSecretKey;
  }
  return identity;
}
