import type { InPlaceVia } from "./deliver.js";

export type SessionSurfaceKind = "protocol" | "terminal" | "gui";

const priority: SessionSurfaceKind[] = ["protocol", "terminal", "gui"];

// A live owner is exclusive. Never retry an uncertain write on another surface.
export function resolveSessionDeliveryLadder(
  attached: SessionSurfaceKind | null,
  available: readonly SessionSurfaceKind[] = priority,
  preference: readonly SessionSurfaceKind[] = [],
): SessionSurfaceKind[] {
  if (attached) return [attached];
  return [...new Set([...preference, ...priority])].filter(kind => available.includes(kind));
}

export function inPlaceReceipt(place: { via: InPlaceVia; location: string }) {
  const surface: SessionSurfaceKind =
    place.via === "t3"
    || place.via === "claude-channel"
    || place.via === "codex-daemon"
    || place.via === "codex-queue"
    || place.via === "antigravity-app"
      ? "protocol"
      : place.via === "scout-app" || (place.via === "scout-computer" && !place.location.startsWith("terminal "))
        ? "gui" : "terminal";
  return { ...surfaceReceipt(surface), method: place.via };
}

export function surfaceReceipt(surface: SessionSurfaceKind) {
  return { surface, ladderAttempted: resolveSessionDeliveryLadder(surface) };
}

// Codex is discovered as app-held and submitted via codex queue or Scout Computer.
export function sameOwner(probe: { via: InPlaceVia; location: string }, at: { via: InPlaceVia; location: string }) {
  if (probe.via === "scout-app") return at.via === "codex-queue" || inPlaceReceipt(at).surface === "gui";
  return at.via === probe.via && at.location === probe.location;
}
