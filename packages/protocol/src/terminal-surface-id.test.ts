import { describe, expect, test } from "bun:test";

import {
  formatTerminalSurfaceId,
  isTerminalSurfaceId,
  legacyTerminalSurfaceKey,
  parseTerminalSurfaceId,
  terminalSurfaceIdsEqual,
} from "./terminal-surface-id.js";
import {
  terminalSurfaceIdForSurface,
  terminalSurfaceMatchesId,
  type TerminalSurface,
} from "./terminal-sessions.js";

const surface: TerminalSurface = {
  backend: "tmux",
  sessionName: "relay-openscout-main-host-local-claude",
  paneId: null,
  attachCommand: ["tmux", "attach", "-t", "relay-openscout-main-host-local-claude"],
  observeCommand: null,
  relay: { backend: "tmux", sessionName: "relay-openscout-main-host-local-claude" },
};

describe("terminal surface ids", () => {
  test("formats deterministic, URL-safe, distinct ids and rejects empty backend or hostSession", () => {
    const full = { backend: "zellij", hostSession: "scout-main", paneId: "terminal_3", nodeId: "node-abc" };
    const id = formatTerminalSurfaceId(full);
    expect(isTerminalSurfaceId(id)).toBe(true);
    expect(parseTerminalSurfaceId(id)).toEqual(full);

    expect(formatTerminalSurfaceId({ backend: "tmux", hostSession: "a" }))
      .toBe(formatTerminalSurfaceId({ backend: "tmux", hostSession: "a", paneId: null, nodeId: null }));

    for (const hostSession of ["a:b:c", "with space", "emoji-🌱", "colons::everywhere", "-leading-dash"]) {
      expect(parseTerminalSurfaceId(formatTerminalSurfaceId({ backend: "tmux", hostSession }))?.hostSession).toBe(hostSession);
    }

    const urlSafe = formatTerminalSurfaceId({ backend: "zellij", hostSession: "a b:c/d?e#f" });
    expect(encodeURIComponent(urlSafe)).toBe(urlSafe);

    const base = { backend: "zellij", hostSession: "scout-main" };
    expect(formatTerminalSurfaceId(base)).not.toBe(formatTerminalSurfaceId({ ...base, paneId: "terminal_1" }));
    expect(formatTerminalSurfaceId(base)).not.toBe(formatTerminalSurfaceId({ ...base, nodeId: "node-b" }));
    expect(formatTerminalSurfaceId({ backend: "tmux", hostSession: "main" }))
      .not.toBe(formatTerminalSurfaceId({ backend: "zellij", hostSession: "main" }));

    expect(() => formatTerminalSurfaceId({ backend: "", hostSession: "a" })).toThrow();
    expect(() => formatTerminalSurfaceId({ backend: "tmux", hostSession: "  " })).toThrow();
  });

  test("parses legacy backend:name keys, rejects invalid/truncated tokens, and compares semantic identity", () => {
    expect(parseTerminalSurfaceId("tmux:relay-main")).toEqual({
      backend: "tmux",
      hostSession: "relay-main",
      paneId: null,
      nodeId: null,
    });
    expect(parseTerminalSurfaceId("herdr:scout-local-1")?.backend).toBe("herdr");

    for (const value of [null, undefined, "", "   ", "no-separator", ":leading", "srf1.", "srf1.!!!", "srf1.QQ"]) {
      expect(parseTerminalSurfaceId(value)).toBeNull();
    }
    const opaque = formatTerminalSurfaceId({ backend: "tmux", hostSession: "relay-main" });
    expect(parseTerminalSurfaceId(opaque.slice(0, opaque.length - 4))).toBeNull();

    expect(terminalSurfaceIdsEqual(opaque, "tmux:relay-main")).toBe(true);
    expect(terminalSurfaceIdsEqual(opaque, "zellij:relay-main")).toBe(false);
    expect(terminalSurfaceIdsEqual(opaque, null)).toBe(false);
  });

  test("derives, prefers stored ids, and matches pane-scoped handles against surfaces", () => {
    expect(terminalSurfaceIdForSurface(surface)).toBe(formatTerminalSurfaceId({ backend: "tmux", hostSession: surface.sessionName }));
    expect(terminalSurfaceIdForSurface({ ...surface, surfaceId: "srf1.stored" })).toBe("srf1.stored");

    expect(terminalSurfaceMatchesId(surface, terminalSurfaceIdForSurface(surface))).toBe(true);
    expect(terminalSurfaceMatchesId(surface, legacyTerminalSurfaceKey({ backend: "tmux", hostSession: surface.sessionName }))).toBe(true);
    expect(terminalSurfaceMatchesId(surface, "tmux:other")).toBe(false);
    expect(terminalSurfaceMatchesId(surface, undefined)).toBe(false);

    const paneHandle = formatTerminalSurfaceId({ backend: "tmux", hostSession: surface.sessionName, paneId: "%3" });
    expect(terminalSurfaceMatchesId(surface, paneHandle)).toBe(false);
    expect(terminalSurfaceMatchesId({ ...surface, paneId: "%3" }, paneHandle)).toBe(true);
    expect(terminalSurfaceMatchesId({ ...surface, paneId: "%3" }, `tmux:${surface.sessionName}`)).toBe(true);
  });

  test("enforces node-scoped isolation across machines and node-less local observations", () => {
    const handleFor = (nodeId: string) => formatTerminalSurfaceId({ backend: "tmux", hostSession: surface.sessionName, nodeId });
    const here = { ...surface, surfaceId: handleFor("node-a") };

    expect(terminalSurfaceMatchesId(here, here.surfaceId)).toBe(true);
    expect(terminalSurfaceMatchesId(here, handleFor("node-b"))).toBe(false);
    expect(terminalSurfaceMatchesId(here, `tmux:${surface.sessionName}`)).toBe(true);

    // Node-less local observations only match the local node's handle when localNodeId is proven.
    expect(terminalSurfaceMatchesId(surface, handleFor("node-a"), { localNodeId: "node-a" })).toBe(true);
    expect(terminalSurfaceMatchesId(surface, handleFor("node-b"), { localNodeId: "node-a" })).toBe(false);
    expect(terminalSurfaceMatchesId(surface, handleFor("node-a"))).toBe(false);
    expect(terminalSurfaceMatchesId(surface, `tmux:${surface.sessionName}`)).toBe(true);
  });
});
