import { hostname, networkInterfaces } from "node:os";
import { resolveBrokerControlUrl } from "@openscout/runtime/local-config";

// A managed agent can inherit its own broker's advertised mesh URL. Local
// CLI and MCP clients must use the control listener, just like permission hooks.
// An explicit remote broker remains remote and retains TLS verification.
export function resolveScoutBrokerUrl(
  env: Record<string, string | undefined> = process.env,
  local: { controlUrl?: () => string; hostNames?: () => Set<string> } = {},
): string {
  const explicit = env.OPENSCOUT_BROKER_URL?.trim();
  if (!explicit) return (local.controlUrl ?? resolveBrokerControlUrl)();
  if (!env.OPENSCOUT_CLIENT_INSTANCE && env.OPENSCOUT_MANAGED_AGENT !== "1" && !env.OPENSCOUT_REPLY_CONTEXT_FILE) return explicit;
  return resolveLocalAgentBrokerUrl(env, local);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function thisHostNames(): Set<string> {
  const names = new Set<string>();
  const name = hostname().toLowerCase();
  names.add(name);
  names.add(name.endsWith(".local") ? name.slice(0, -".local".length) : `${name}.local`);
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) names.add(entry.address.toLowerCase());
  }
  return names;
}

export function resolveLocalAgentBrokerUrl(
  env: Record<string, string | undefined> = process.env,
  local: { controlUrl?: () => string; hostNames?: () => Set<string> } = {},
): string {
  const controlUrl = (local.controlUrl ?? resolveBrokerControlUrl)();
  const explicit = env.OPENSCOUT_BROKER_URL?.trim();
  if (!explicit) return controlUrl;
  let url: URL;
  try { url = new URL(explicit); } catch { throw new Error("Invalid Scout broker URL"); }
  // Never turn an arbitrary HTTPS service or a reverse-proxy path into a local broker.
  if (!url.port || !["http:", "https:"].includes(url.protocol) || url.username || url.password
    || url.pathname !== "/" || url.search || url.hash) return explicit;
  const host = url.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) return explicit;
  const sameHost = host === "0.0.0.0" || (local.hostNames ?? thisHostNames)().has(host.replace(/^\[|\]$/g, ""));
  if (!sameHost) return explicit;
  const port = url.port;
  let control: URL | null = null;
  try { control = new URL(controlUrl); } catch { control = null; }
  // Only recover a legacy advertisement for this instance. Another instance
  // on the same host must never be silently redirected to our socket.
  if (control && LOOPBACK_HOSTS.has(control.hostname) && control.port === port) return controlUrl;
  return explicit;
}
