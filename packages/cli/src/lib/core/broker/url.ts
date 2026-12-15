import { resolveBrokerControlUrl } from "@openscout/runtime/local-config";

export function resolveScoutBrokerUrl(): string {
  const explicit = process.env.OPENSCOUT_BROKER_URL?.trim();
  if (explicit) return explicit;
  return resolveBrokerControlUrl();
}
