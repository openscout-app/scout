import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ANTIGRAVITY_FALLBACK_MODELS,
  discoverLiveAntigravityHub,
  fetchAntigravityAvailableModels,
  splitAntigravityModelLabel,
} from "./antigravity-hub.js";

describe("antigravity-hub", () => {
  test("discovers newest live hub_*.json and ignores dead PIDs", () => {
    const home = mkdtempSync(join(tmpdir(), "scout-agy-hub-"));
    try {
      const daemonDir = join(home, ".gemini", "antigravity", "daemon");
      mkdirSync(daemonDir, { recursive: true });

      const deadFile = join(daemonDir, "hub_41001.json");
      writeFileSync(deadFile, JSON.stringify({ pid: 999_991, httpPort: 41001, csrfToken: "dead-tok" }));

      const oldLive = join(daemonDir, "hub_41002.json");
      writeFileSync(oldLive, JSON.stringify({ pid: 1002, httpPort: 41002, csrfToken: "old-tok" }));
      utimesSync(oldLive, new Date(10_000), new Date(10_000));

      const newestLive = join(daemonDir, "hub_41003.json");
      writeFileSync(newestLive, JSON.stringify({ pid: 1003, httpPort: 41003, csrfToken: "new-tok" }));
      utimesSync(newestLive, new Date(20_000), new Date(20_000));

      const hub = discoverLiveAntigravityHub({
        home,
        isPidAlive: (pid) => pid === 1002 || pid === 1003,
      });

      expect(hub).toMatchObject({
        pid: 1003,
        httpPort: 41003,
        csrfToken: "new-tok",
        lsAddress: "127.0.0.1:41003",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("parses GetAvailableModels in picker sort order and splits effort labels", async () => {
    expect(splitAntigravityModelLabel("Gemini 4 Carbon (High)")).toEqual({
      model: "Gemini 4 Carbon",
      effort: "High",
    });

    const result = await fetchAntigravityAvailableModels({
      env: {
        ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:42100",
        ANTIGRAVITY_CSRF_TOKEN: "csrf-123",
      },
      fetchImpl: async (url, init) => {
        expect(String(url)).toBe(
          "http://127.0.0.1:42100/exa.language_server_pb.LanguageServerService/GetAvailableModels",
        );
        expect((init?.headers as Record<string, string>)["x-codeium-csrf-token"]).toBe("csrf-123");
        return new Response(
          JSON.stringify({
            response: {
              agentModelSorts: [
                { groups: [{ modelIds: ["carbon_high", "neon_low", "carbon_high"] }] },
              ],
              models: {
                carbon_high: { displayName: "Gemini 4 Carbon (High)" },
                neon_low: { displayName: "Gemini 4 Neon (Low)" },
              },
            },
          }),
          { status: 200 },
        );
      },
    });

    expect(result).toEqual({
      live: true,
      models: [
        { id: "carbon_high", label: "Gemini 4 Carbon (High)", model: "Gemini 4 Carbon", effort: "High" },
        { id: "neon_low", label: "Gemini 4 Neon (Low)", model: "Gemini 4 Neon", effort: "Low" },
      ],
    });

    const offline = await fetchAntigravityAvailableModels({
      env: { OPENSCOUT_APP_HOME: "/nonexistent-scout-agy-home" },
    });
    expect(offline).toEqual({ live: false, models: DEFAULT_ANTIGRAVITY_FALLBACK_MODELS });
  });
});
