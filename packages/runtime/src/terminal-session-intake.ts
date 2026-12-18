// Terminal session registry intake: one harness session, N terminal surfaces.
//
// The runtime serves this through `POST /v1/terminal-sessions/intake`, and the
// CLI uses the same function only when it writes to an explicit store or the
// runtime does not answer. One merge policy, wherever the write happens.

import type {
  ControlEvent,
  TerminalSessionRecord,
  TerminalSurface,
} from "@openscout/protocol";

import type { SQLiteControlPlaneStore } from "./sqlite-store.js";

export type TerminalSessionRegistryStore = Pick<
  SQLiteControlPlaneStore,
  "listTerminalSessions" | "upsertTerminalSession"
>;

export type TerminalSessionIntakeInput = {
  harness: string;
  sourceSessionId: string;
  cwd: string;
  resumeCommand: string;
  surface: TerminalSurface;
};

/** Replace the surface with the same backend and session name, or append it. */
export function mergeTerminalSurfaces(
  existing: readonly TerminalSurface[],
  next: TerminalSurface,
): TerminalSurface[] {
  const key = terminalSurfaceMergeKey(next);
  let replaced = false;
  const merged = existing.map((surface) => {
    if (terminalSurfaceMergeKey(surface) !== key) {
      return surface;
    }
    replaced = true;
    return {
      ...surface,
      ...next,
      paneId: next.paneId ?? surface.paneId,
      state: next.state ?? surface.state,
      socketDir: next.socketDir ?? surface.socketDir,
      relay: {
        ...surface.relay,
        ...next.relay,
      },
    };
  });
  if (!replaced) {
    merged.push(next);
  }
  return merged;
}

function terminalSurfaceMergeKey(surface: Pick<TerminalSurface, "backend" | "sessionName">): string {
  return `${surface.backend}:${surface.sessionName}`;
}

/** Record a harness session's terminal surface: one row per harness session. */
export function intakeTerminalSession(
  store: TerminalSessionRegistryStore,
  input: TerminalSessionIntakeInput,
  writer: { source: string } = { source: "scout-runtime" },
): TerminalSessionRecord {
  const existing = store.listTerminalSessions({
    harness: input.harness,
    sourceSessionId: input.sourceSessionId,
    limit: 1,
  })[0];
  return store.upsertTerminalSession({
    ...(existing ? { id: existing.id } : {}),
    harness: input.harness,
    sourceSessionId: input.sourceSessionId,
    cwd: input.cwd,
    resumeCommand: input.resumeCommand,
    surfaces: mergeTerminalSurfaces(existing?.surfaces ?? [], input.surface),
    metadata: {
      ...(existing?.metadata ?? {}),
      source: writer.source,
      updatedBy: "session_intake",
    },
  });
}

/** Validate an intake request body. Throws with the field that is wrong. */
export function parseTerminalSessionIntakeInput(body: unknown): TerminalSessionIntakeInput {
  const value = (body ?? {}) as Record<string, unknown>;
  const text = (key: string, required: boolean): string => {
    const raw = value[key];
    if (raw === undefined && !required) return "";
    if (typeof raw !== "string" || (required && !raw.trim())) throw new Error(`${key} is required`);
    return raw.trim();
  };
  const surface = value.surface as Partial<TerminalSurface> | undefined;
  if (!surface || typeof surface !== "object") throw new Error("surface is required");
  if (typeof surface.backend !== "string" || !surface.backend.trim()) throw new Error("surface.backend is required");
  if (typeof surface.sessionName !== "string" || !surface.sessionName.trim()) throw new Error("surface.sessionName is required");
  if (!Array.isArray(surface.attachCommand)) throw new Error("surface.attachCommand is required");
  if (!surface.relay || typeof surface.relay !== "object") throw new Error("surface.relay is required");
  return {
    harness: text("harness", true),
    sourceSessionId: text("sourceSessionId", true),
    cwd: text("cwd", false),
    resumeCommand: text("resumeCommand", false),
    surface: surface as TerminalSurface,
  };
}

/** The ephemeral event that tells live readers a registry row changed. */
export function terminalSessionUpsertedEvent(
  record: TerminalSessionRecord,
  actorId: string,
): ControlEvent {
  return {
    id: `terminal-session-${record.id}-${record.updatedAt}`,
    kind: "terminal_session.upserted",
    ts: record.updatedAt,
    actorId,
    payload: {
      id: record.id,
      harness: record.harness,
      sourceSessionId: record.sourceSessionId,
      updatedAt: record.updatedAt,
    },
  };
}
