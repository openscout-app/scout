import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLocalBrokerOrigin } from "./broker-transport.js";
import { deriveOpenScoutInstanceLayout } from "./instance.js";
import { resolveBrokerPort } from "./local-config.js";
import { resolveOpenScoutStateDirectory } from "./support-paths.js";

// Every broker call looks these up, so they read the environment and
// config.json and nothing else. The service config carries the same values.

/** True for paths under /tmp, /private/tmp, or os.tmpdir() — transient dirs. */
export function isTmpPath(p: string): boolean {
  if (/^\/(?:private\/)?tmp(?:\/|$)/.test(p)) return true;
  const sysTmp = tmpdir().replace(/\/+$/, "");
  if (!sysTmp) return false;
  const privateSysTmp = sysTmp.startsWith("/private/") ? sysTmp.slice("/private".length) : `/private${sysTmp}`;
  return p === sysTmp || p.startsWith(`${sysTmp}/`) || p === privateSysTmp || p.startsWith(`${privateSysTmp}/`);
}

export function buildDefaultBrokerSocketPath(runtimeDirectory: string): string {
  return join(runtimeDirectory, "broker.sock");
}

export function resolveBrokerListenPort(): number {
  return Number.parseInt(process.env.OPENSCOUT_BROKER_PORT ?? String(resolveBrokerPort()), 10);
}

export function resolveBrokerListenSocketPath(): string {
  const explicit = process.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim();
  if (explicit) return explicit;
  if (process.env.OPENSCOUT_SUPPORT_DIRECTORY?.trim()) {
    const supportDirectory = resolveOpenScoutStateDirectory();
    if (isTmpPath(supportDirectory)) return buildDefaultBrokerSocketPath(join(supportDirectory, "runtime"));
  }
  return deriveOpenScoutInstanceLayout().brokerSocketPath;
}

/** Never infer a socket from an advertised peer URL, even our own. */
export function resolveBrokerSocketPathForBaseUrl(
  baseUrl: string,
  listener?: { brokerPort: number; brokerSocketPath: string },
): string | null {
  const url = new URL(baseUrl);
  if (!isLocalBrokerOrigin(url)) return null;
  if (Number(url.port || 80) !== (listener?.brokerPort ?? resolveBrokerListenPort())) return null;
  return listener?.brokerSocketPath ?? resolveBrokerListenSocketPath();
}
