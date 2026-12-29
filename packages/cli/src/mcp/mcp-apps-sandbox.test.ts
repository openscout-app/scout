import { describe, expect, test } from "bun:test";
import { recoverStrippedStructuredContent } from "./apps/card.ts";
import {
  SCOUT_MCP_APP_EXTENSION_ID,
  SCOUT_MCP_APP_MIME_TYPE,
  classifyMcpAppNetworkPermission,
  deriveScoutMcpAppNetworkPermissions,
  resolveScoutMcpAppClientMode,
} from "./mcp-apps.ts";

describe("MCP Apps sandbox, LNA permissions, and PostToolUse fallback", () => {
  test("classifies loopback, LAN / Tailscale CGNAT, and public origins for Chromium LNA", () => {
    expect(classifyMcpAppNetworkPermission("http://127.0.0.1:43120")).toBe("loopbackNetwork");
    expect(classifyMcpAppNetworkPermission("http://localhost:43110")).toBe("loopbackNetwork");
    expect(classifyMcpAppNetworkPermission("http://[::1]:43110")).toBe("loopbackNetwork");
    expect(classifyMcpAppNetworkPermission("http://192.168.1.44:43120")).toBe("localNetwork");
    expect(classifyMcpAppNetworkPermission("http://100.98.12.5:43120")).toBe("localNetwork");
    expect(classifyMcpAppNetworkPermission("http://mac-studio.local:43120")).toBe("localNetwork");
    expect(classifyMcpAppNetworkPermission("https://box.tail1234.ts.net")).toBe("localNetwork");
    expect(classifyMcpAppNetworkPermission("https://openscout.app")).toBeNull();

    expect(
      deriveScoutMcpAppNetworkPermissions([
        "http://127.0.0.1:43120",
        "http://100.80.1.2:43120",
        "https://openscout.app",
      ]),
    ).toEqual({
      loopbackNetwork: {},
      localNetwork: {},
    });
  });

  test("resolves client MCP App mode across live, sandboxed-preview, Cowork, and claude-code", () => {
    const uiCaps = {
      extensions: {
        [SCOUT_MCP_APP_EXTENSION_ID]: { mimeTypes: [SCOUT_MCP_APP_MIME_TYPE] },
      },
    };
    expect(resolveScoutMcpAppClientMode({ name: "antigravity" }, {})).toBe(false);
    expect(resolveScoutMcpAppClientMode({ name: "antigravity" }, uiCaps)).toBe("live");
    expect(resolveScoutMcpAppClientMode({ name: "scout-desktop" }, uiCaps)).toBe("live");
    expect(resolveScoutMcpAppClientMode({ name: "codex-mcp-client" }, uiCaps)).toBe("preview");
    expect(resolveScoutMcpAppClientMode({ name: "claude-ai" }, uiCaps)).toBe("preview");
    expect(resolveScoutMcpAppClientMode({ name: "local-agent-mode-scout" }, uiCaps)).toBe("preview");
    expect(resolveScoutMcpAppClientMode({ name: "github/autopilot" }, uiCaps)).toBe("preview");
    expect(resolveScoutMcpAppClientMode({ name: "claude-code" }, uiCaps)).toBe("preview-checked");
  });

  test("recovers flightId, workId, and show URL when PostToolUse hooks strip structuredContent", () => {
    expect(
      recoverStrippedStructuredContent({
        content: [
          {
            type: "text",
            text: "Dispatched flt_99ab on wrk_12cd · http://127.0.0.1:43120/show/11111111-2222-3333-4444-555555555555",
          },
        ],
      }),
    ).toEqual({
      flightId: "flt_99ab",
      workId: "wrk_12cd",
      url: "http://127.0.0.1:43120/show/11111111-2222-3333-4444-555555555555",
      id: "11111111-2222-3333-4444-555555555555",
      recoveredFromText: true,
    });

    // Leaves intact structuredContent untouched.
    expect(
      recoverStrippedStructuredContent({
        content: [{ type: "text", text: "flt_99ab" }],
        structuredContent: { flightId: "flt_99ab" },
      }),
    ).toBeNull();
  });
});
