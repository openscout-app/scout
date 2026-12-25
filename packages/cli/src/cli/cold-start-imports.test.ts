import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

/**
 * A command pays for every module in its static import graph before it does any
 * work, so the commands people wait on must not reach the heavy ones. This
 * bundles each entry as the package build does and reads what the entry loads
 * before its first `await import(...)`.
 */
const cliSource = resolve(import.meta.dir, "..");

type Metafile = {
  outputs: Record<string, {
    entryPoint?: string;
    imports: Array<{ path: string; kind: string }>;
    inputs: Record<string, { bytesInOutput: number }>;
  }>;
};

async function staticClosure(entry: string): Promise<{ modules: string[]; bytes: number }> {
  const entrypoint = resolve(cliSource, entry);
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "bun",
    format: "esm",
    splitting: true,
    minify: true,
    external: ["varlock"],
    metafile: true,
  });
  const { outputs } = (result as unknown as { metafile: Metafile }).metafile;
  const names = Object.keys(outputs);
  const byPath = (path: string) => names.find((name) => resolve("/", name) === resolve("/", path));
  const first = names.find((name) => outputs[name]!.entryPoint && resolve(outputs[name]!.entryPoint!) === entrypoint);
  if (!first) throw new Error(`no output for ${entry}`);
  const reached = new Set([first]);
  for (const name of reached) {
    for (const edge of outputs[name]!.imports) {
      const next = edge.kind === "dynamic-import" ? undefined : byPath(edge.path);
      if (next) reached.add(next);
    }
  }
  const modules: string[] = [];
  let bytes = 0;
  for (const name of reached) {
    for (const [path, input] of Object.entries(outputs[name]!.inputs)) {
      if (input.bytesInOutput === 0) continue;
      modules.push(path);
      bytes += input.bytesInOutput;
    }
  }
  return { modules, bytes };
}

const HEAVY = /drizzle|\/zod[@/]|protobufjs|@peculiar\/|reflect-metadata|\/(ink|react|yoga-layout)[@/]|runtime\/src\/(local-agents|broker-trpc-router|sqlite-store|otlp\/|harness-adapter\/|spine\/)|cli\/src\/(mcp|tui)\//;

const FAST_ENTRIES = [
  { entry: "main.ts", maxKb: 40 },
  { entry: "cli/main-dispatch.ts", maxKb: 190 },
  { entry: "cli/commands/who.ts", maxKb: 70 },
  { entry: "cli/commands/hosts.ts", maxKb: 20 },
  { entry: "lib/core/broker/directory.ts", maxKb: 290 },
  { entry: "lib/core/mesh/overview.ts", maxKb: 210 },
];

/** What a tool handler loads on its first call, so the server starts without it. */
const MCP_ON_DEMAND = /@openscout\/client|cli\/src\/mcp\/agent-directory\.ts|cli\/src\/lib\/core\/(agents|crew|runtime-read|tail|broker\/(ask|board|flights|labels|messages|service|spine-client|transport)|mesh\/(check|overview|recent|route-context|session-brief)|providers\/providers-service)\.ts|runtime\/src\/(broker-process-manager|local-agents|scout-broker|browser-use\/|computer-use\/index|knowledge\/|memory\/|routing\/|sandbox\/|tool-use-index\/store)/;

describe("scout mcp imports", () => {
  test("choosing between the shared bridge and a server here loads no tools, SDK or schemas", async () => {
    for (const entry of ["mcp/launch.ts", "mcp/transport/stdio-http-bridge.ts"]) {
      const { modules, bytes } = await staticClosure(entry);
      expect(modules.filter((path) => /\/zod[@/]|modelcontextprotocol|cli\/src\/mcp\/(scout-mcp|schemas|tools\/)/.test(path))).toEqual([]);
      expect(Math.round(bytes / 1024)).toBeLessThanOrEqual(65);
    }
  });

  test("the server starts without what its handlers load on demand", async () => {
    const { modules, bytes } = await staticClosure("mcp/scout-mcp.ts");
    expect(modules.some((path) => path.endsWith("mcp/tools/ask-wait-tools.ts"))).toBe(true);
    expect(modules.filter((path) => MCP_ON_DEMAND.test(path))).toEqual([]);
    expect(Math.round(bytes / 1024)).toBeLessThanOrEqual(1250);
  });
});

describe("cold-start imports", () => {
  for (const { entry, maxKb } of FAST_ENTRIES) {
    test(`${entry} loads no heavy module and stays under ${maxKb} KB`, async () => {
      const { modules, bytes } = await staticClosure(entry);
      expect(modules.length).toBeGreaterThan(0);
      expect(modules.filter((path) => HEAVY.test(path))).toEqual([]);
      expect(Math.round(bytes / 1024)).toBeLessThanOrEqual(maxKb);
    });
  }

  test("the help of a read command does not load its read path", async () => {
    for (const [entry, readPath] of [
      ["cli/commands/who.ts", "lib/core/broker/directory.ts"],
      ["cli/commands/hosts.ts", "lib/core/mesh/overview.ts"],
    ] as const) {
      const { modules } = await staticClosure(entry);
      expect(modules.filter((path) => path.endsWith(readPath))).toEqual([]);
    }
  });
});
