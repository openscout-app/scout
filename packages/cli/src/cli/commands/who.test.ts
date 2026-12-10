import { describe, expect, test } from "bun:test";

import { createScoutCommandContext } from "../context.ts";
import { renderWhoCommandHelp, runWhoCommand, selectWhoDisplayEntries } from "./who.ts";
import { parseWhoCommandOptions } from "../options.ts";
import type { ScoutWhoEntry } from "../../lib/core/broker/service.ts";

describe("who command help", () => {
  test("documents routing discovery and qualified handles", () => {
    const help = renderWhoCommandHelp();

    expect(help).toContain("List agents known to the broker");
    expect(help).toContain("exact target");
    expect(help).toContain("Short handles");
    expect(help).toContain("@talkie#codex?5.5");
    expect(help).toContain("--machine <name>");
  });

  test("parses machine, all, limit, and context root together and rejects missing or unknown flags", () => {
    expect(parseWhoCommandOptions(["--machine", "mini", "--context-root", "/work", "--all", "--limit", "25"], "/tmp")).toMatchObject({
      machine: "mini",
      currentDirectory: "/work",
      all: true,
      limit: 25,
    });
    expect(parseWhoCommandOptions(["--machine=node-1", "--limit=10"], "/tmp")).toMatchObject({ machine: "node-1", limit: 10 });
    for (const args of [["--machine"], ["--machine="], ["--machine", "--since"], ["--limit"], ["--limit=0"], ["--limit=-3"], ["--limit=abc"], ["--topic", "hello"]]) {
      expect(() => parseWhoCommandOptions(args, "/tmp")).toThrow();
    }
  });

  test("bounds offline historical broker entries by default while preserving --all and --limit", () => {
    const makeEntry = (id: string, state: ScoutWhoEntry["state"], registrationKind: ScoutWhoEntry["registrationKind"] = "broker"): ScoutWhoEntry => ({
      agentId: id,
      nodeId: "node-1",
      nodeName: "host",
      projectRoot: null,
      state,
      messages: 0,
      lastSeen: 1000,
      registrationKind,
      activeTaskCount: 0,
      activeTaskIds: [],
    });

    const entries: ScoutWhoEntry[] = [
      makeEntry("active-1", "online"),
      makeEntry("configured-1", "offline", "configured"),
      ...Array.from({ length: 120 }, (_, i) => makeEntry(`stale-${i}`, "offline", "broker")),
    ];

    const defaultSelected = selectWhoDisplayEntries(entries);
    expect(defaultSelected.entries.map((e) => e.agentId)).toEqual(["active-1", "configured-1"]);
    expect(defaultSelected.omitted).toBe(120);

    const allSelected = selectWhoDisplayEntries(entries, { all: true });
    expect(allSelected.entries).toHaveLength(122);
    expect(allSelected.omitted).toBe(0);

    const limitedAll = selectWhoDisplayEntries(entries, { all: true, limit: 10 });
    expect(limitedAll.entries).toHaveLength(10);
    expect(limitedAll.omitted).toBe(112);

    const offlineOnly = entries.slice(2);
    const fallbackSelected = selectWhoDisplayEntries(offlineOnly);
    expect(fallbackSelected.entries).toHaveLength(20);
    expect(fallbackSelected.omitted).toBe(100);
  });

  test("prints help before broker access", async () => {
    const lines: string[] = [];
    const context = createScoutCommandContext({
      cwd: "/tmp/openscout-test",
      env: {},
      stdout: (line) => lines.push(line),
      stderr: () => undefined,
      isTty: false,
    });

    await runWhoCommand(context, ["--help"]);

    expect(lines.join("\n")).toContain("Usage: scout who");
  });
});
