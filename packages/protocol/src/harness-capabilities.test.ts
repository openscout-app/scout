import { describe, expect, test } from "bun:test";

import { AGENT_HARNESSES } from "./actors.js";
import {
  HARNESS_CAPABILITIES,
  canonicalizeHarnessId,
  harnessCapabilitiesFor,
  harnessSteerModeToSessionSteering,
  harnessSupports,
  listHarnessesByCapability,
  narrowSessionSteering,
  sessionSteeringCeilingFor,
} from "./harness-capabilities.js";
import { SCOUT_LAUNCHABLE_HARNESSES, SCOUT_RUNTIME_HARNESS_ALIASES } from "./runtime-catalog-contract.js";

describe("protocol harness capability matrix", () => {
  test("covers every canonical AgentHarness with unique ids and aliases", () => {
    expect(Object.keys(HARNESS_CAPABILITIES).sort()).toEqual([...AGENT_HARNESSES].sort());

    const seenAliases = new Set<string>();
    for (const id of AGENT_HARNESSES) {
      const entry = HARNESS_CAPABILITIES[id];
      expect(entry.id).toBe(id);
      expect(entry.displayLabel.trim().length).toBeGreaterThan(0);
      expect(canonicalizeHarnessId(id)).toBe(id);
      for (const alias of entry.aliases) {
        const key = alias.toLowerCase();
        expect(seenAliases.has(key)).toBe(false);
        seenAliases.add(key);
        expect(canonicalizeHarnessId(alias)).toBe(id);
      }
    }
  });

  test("marks every runtime-catalog launchable harness as launchable and agrees on aliases", () => {
    for (const id of SCOUT_LAUNCHABLE_HARNESSES) {
      expect(harnessSupports(id, "launchable")).toBe(true);
    }
    for (const [alias, canonical] of Object.entries(SCOUT_RUNTIME_HARNESS_ALIASES)) {
      expect(canonicalizeHarnessId(alias)).toBe(canonical);
    }
  });

  test("resolves aliases and high-level capability queries deterministically", () => {
    expect(harnessCapabilitiesFor("agy")).toMatchObject({
      id: "antigravity",
      integration: "acp",
      elicitation: "hook",
      resume: "acp_resume",
      steer: "live_turn",
    });
    expect(harnessCapabilitiesFor("claude-code")).toMatchObject({
      id: "claude",
      integration: "native_stream",
      elicitation: "hook",
      fork: "native",
      effortFamily: "claude",
    });
    expect(harnessCapabilitiesFor("unknown-harness")).toBeUndefined();

    expect(harnessSupports("codex", "liveSteer")).toBe(true);
    expect(harnessSupports("antigravity", "liveSteer")).toBe(true);
    expect(harnessSupports("claude", "hooks")).toBe(true);
    expect(harnessSupports("agy", "hooks")).toBe(true);
    expect(harnessSupports("http", "elicitation")).toBe(false);
    expect(harnessSupports("unknown", "resume")).toBe(false);

    const hookHarnesses = listHarnessesByCapability((entry) => entry.supportsHooks).map((entry) => entry.id);
    expect(hookHarnesses).toEqual(["claude", "antigravity"]);
  });

  test("maps static steer modes to session steering ceilings and only narrows", () => {
    expect(harnessSteerModeToSessionSteering("live_turn")).toBe("inject");
    expect(harnessSteerModeToSessionSteering("queued")).toBe("queue");
    expect(harnessSteerModeToSessionSteering("none")).toBe("none");

    expect(sessionSteeringCeilingFor("codex")).toBe("inject");
    expect(sessionSteeringCeilingFor("claude")).toBe("queue");
    expect(sessionSteeringCeilingFor("http")).toBe("none");
    expect(sessionSteeringCeilingFor("unknown")).toBe("none");

    // Narrowing succeeds.
    expect(narrowSessionSteering("inject", "inject")).toBe("inject");
    expect(narrowSessionSteering("inject", "queue")).toBe("queue");
    expect(narrowSessionSteering("inject", "none")).toBe("none");
    expect(narrowSessionSteering("queue", "none")).toBe("none");

    // Widening is clamped to the harness ceiling.
    expect(narrowSessionSteering("queue", "inject")).toBe("queue");
    expect(narrowSessionSteering("none", "inject")).toBe("none");
    expect(narrowSessionSteering("none", "queue")).toBe("none");
  });
});
