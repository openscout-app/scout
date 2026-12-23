import type { ObservedSessionDelivery } from "@openscout/protocol";

export function radarDeliveryLabel(delivery?: ObservedSessionDelivery): string | null {
  if (!delivery) return null;
  if (!delivery.via) return delivery.state === "conflict" ? "check identity" : "unavailable";
  const via = delivery.via === "claude-channel" ? "MCP channel" : "Claude attach";
  return delivery.state === "idle" ? via : `${via} · ${delivery.state}`;
}
