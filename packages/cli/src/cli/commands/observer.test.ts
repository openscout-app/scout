import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeDefinition } from "@openscout/protocol";

import { createScoutCommandContext } from "../context.ts";
import { findScoutCommandRegistration } from "../registry.ts";
import {
  MESH_OBSERVERS_PATH,
  readObserversOnMachine,
  renderObserverSnapshot,
  runObserverCommand,
  type ObserverStatusSnapshot,
} from "./observer.ts";

const root = mkdtempSync(join(tmpdir(), "scout-observer-cli-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function createMemoryContext(homeDir: string, mode: "plain" | "json" = "plain") {
  const lines: string[] = [];
  const context = createScoutCommandContext({
    outputMode: mode,
    env: { OPENSCOUT_HOME: homeDir },
    stdout: (text) => {
      lines.push(text.replace(/\n$/, ""));
    },
  });
  return { context, lines };
}

function sampleSnapshot(overrides: Partial<ObserverStatusSnapshot> = {}): ObserverStatusSnapshot {
  return {
    observers: [
      {
        id: "general",
        kind: "vercel-board",
        label: "Team General",
        enabled: true,
        state: "observing",
        lastReconciledAt: 1_000,
        lastGoodAt: 1_000,
        metadata: {
          url: "https://api.vercel.com/v1/messageboard/boards/General?teamId=acme",
          channels: ["scout/work", "scout/decisions"],
          subscribedThreads: 2,
        },
      },
    ],
    problems: [],
    adapters: ["hosted-board", "vercel-board"],
    lastReconciledAt: 1_000,
    ...overrides,
  };
}

describe("scout observer CLI", () => {
  test("add, disable, enable, and remove manage observers.json atomically and reconcile immediately", async () => {
    const homeDir = join(root, "home-crud");
    const { context, lines } = createMemoryContext(homeDir);
    let reconciles = 0;
    const deps = {
      readLocal: async () => sampleSnapshot({ observers: [] }),
      reconcileLocal: async () => {
        reconciles += 1;
        return sampleSnapshot();
      },
    };

    await runObserverCommand(
      context,
      [
        "add",
        "general",
        "--team",
        "acme",
        "--board",
        "General",
        "--credential",
        "secret_cli:SCOUT_VERCEL_BOARD_TOKEN",
        "--channels",
        "scout/work,scout/decisions",
        "--label",
        "Team General",
      ],
      deps,
    );
    expect(reconciles).toBe(1);
    expect(lines.join("\n")).toContain("general (Team General)");
    expect(lines.join("\n")).toContain("observing");

    const filePath = join(homeDir, "observers.json");
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(filePath, "utf8")) as { observers: Array<Record<string, unknown>> };
    expect(saved.observers).toHaveLength(1);
    expect(saved.observers[0]).toMatchObject({
      id: "general",
      kind: "vercel-board",
      team: "acme",
      board: "General",
      credential: "secret_cli:SCOUT_VERCEL_BOARD_TOKEN",
      channels: ["scout/work", "scout/decisions"],
      enabled: true,
    });

    // Duplicate id rejected without --replace; raw tokens rejected before touching disk.
    await expect(
      runObserverCommand(
        context,
        ["add", "general", "--team", "acme", "--credential", "secret_cli:SCOUT_VERCEL_BOARD_TOKEN"],
        deps,
      ),
    ).rejects.toThrow("already exists");
    await expect(
      runObserverCommand(
        context,
        ["add", "bad-tok", "--url", "https://board.example/t/1", "--credential", "raw-secret-token"],
        deps,
      ),
    ).rejects.toThrow("credential reference");

    // Disable -> enabled: false
    await runObserverCommand(context, ["disable", "general"], deps);
    expect(JSON.parse(readFileSync(filePath, "utf8")).observers[0].enabled).toBe(false);

    // Enable -> enabled: true
    await runObserverCommand(context, ["enable", "general"], deps);
    expect(JSON.parse(readFileSync(filePath, "utf8")).observers[0].enabled).toBe(true);

    // Remove -> empty list
    await runObserverCommand(context, ["remove", "general"], deps);
    expect(JSON.parse(readFileSync(filePath, "utf8")).observers).toEqual([]);
    expect(reconciles).toBe(4);
  });

  test("routes observer status --on <machine> across mesh via /v1/mesh/observers", async () => {
    const localNode: NodeDefinition = {
      id: "local-box-openscout",
      meshId: "openscout",
      name: "local-box",
      hostName: "local-box",
      advertiseScope: "mesh",
      brokerUrl: "http://127.0.0.1:43110",
      capabilities: ["broker", "mesh"],
      registeredAt: 1,
    };
    const remoteNode: NodeDefinition = {
      id: "remote-box-openscout",
      meshId: "openscout",
      name: "remote-box",
      hostName: "remote-box.local",
      advertiseScope: "mesh",
      brokerUrl: "http://remote-box:43110",
      capabilities: ["broker", "mesh"],
      registeredAt: 1,
    };
    const calls: string[] = [];
    const inventoryPaths: string[] = [];
    const remote = await readObserversOnMachine("remote-box", {
      readLocal: async (path) => {
        inventoryPaths.push(path);
        if (path === "/v1/node") return localNode;
        if (path === "/v1/mesh/nodes") return { [remoteNode.id]: remoteNode };
        throw new Error(`unexpected local path: ${path}`);
      },
      peerFetch: async (baseUrl, path) => {
        calls.push(`${baseUrl}${path}`);
        return new Response(JSON.stringify(sampleSnapshot({ nodeId: remoteNode.id })), { status: 200 });
      },
      readLocalObservers: async () => {
        throw new Error("should not call local observers");
      },
    });
    expect(inventoryPaths.sort()).toEqual(["/v1/mesh/nodes", "/v1/node"]);
    expect(remote.nodeId).toBe(remoteNode.id);
    expect(calls).toEqual([`http://remote-box:43110${MESH_OBSERVERS_PATH}`]);
    expect(renderObserverSnapshot(remote)).toContain("on remote-box-openscout");

    const localSnapshot = await readObserversOnMachine("local-box", {
      inventory: { localNode, knownNodes: { [remoteNode.id]: remoteNode } },
      readLocalObservers: async () => sampleSnapshot({ nodeId: localNode.id }),
    });
    expect(localSnapshot.nodeId).toBe(localNode.id);
  });

  test("registers observer and observers alias in the command registry", () => {
    expect(findScoutCommandRegistration("observer")?.name).toBe("observer");
    expect(findScoutCommandRegistration("observers")?.canonicalName).toBe("observer");
  });
});
