import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTROL_PLANE_SCHEMA_VERSION,
  CONTROL_PLANE_SQLITE_SCHEMA,
  HOST_RESOURCE_LEASES_SQLITE_SCHEMA,
  INTEGRATION_SETUP_SQLITE_SCHEMA,
  INTEGRATION_SLACK_DELIVERY_SCHEMA,
  INTEGRATION_SLACK_EVENTS_SCHEMA,
  INTEGRATION_WORKER_SQLITE_SCHEMA,
  VERCEL_BOARD_SQLITE_SCHEMA,
  WORK_RUNS_AND_EVIDENCE_SQLITE_SCHEMA,
  WORK_STEPS_SQLITE_SCHEMA,
} from "@openscout/runtime/schema-sql";
import { CONTROL_PLANE_SQLITE_SCHEMA as FULL_SCHEMA_SQL } from "@openscout/runtime/schema";
import { PROJECT_AGENT_INSTRUCTION_CANDIDATES as DISCOVERY_CANDIDATES } from "@openscout/runtime/openscout-discovery";
import { PROJECT_AGENT_INSTRUCTION_CANDIDATES as SETUP_CANDIDATES } from "@openscout/runtime/setup";

const HEAVY_DEPENDENCIES = [
  "drizzle-orm",
  "zod",
  "asn1js",
  "@peculiar/x509",
  "tsyringe",
  "reflect-metadata",
  "@noble/post-quantum",
] as const;

const RUNTIME_PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function bundleImport(specifier: string, exportName: string): Promise<string> {
  const dir = mkdtempSync(join(RUNTIME_PACKAGE_DIR, ".tmp-subpath-bundle-"));
  try {
    const entry = join(dir, "entry.ts");
    writeFileSync(entry, `import { ${exportName} } from ${JSON.stringify(specifier)};\nconsole.log(${exportName});\n`);
    const result = await Bun.build({
      entrypoints: [entry],
      target: "bun",
      minify: false,
    });
    expect(result.success).toBe(true);
    expect(result.outputs.length).toBeGreaterThan(0);
    return await result.outputs[0]!.text();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("@openscout/runtime leaf subpath exports", () => {
  test("schema-sql exports raw DDL constants identical to schema", () => {
    expect(CONTROL_PLANE_SCHEMA_VERSION).toBeGreaterThan(0);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toBe(FULL_SCHEMA_SQL);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain("CREATE TABLE IF NOT EXISTS nodes");
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(INTEGRATION_SLACK_EVENTS_SCHEMA);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(INTEGRATION_SLACK_DELIVERY_SCHEMA);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(INTEGRATION_WORKER_SQLITE_SCHEMA);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(INTEGRATION_SETUP_SQLITE_SCHEMA);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(VERCEL_BOARD_SQLITE_SCHEMA);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(WORK_RUNS_AND_EVIDENCE_SQLITE_SCHEMA);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(HOST_RESOURCE_LEASES_SQLITE_SCHEMA);
    expect(CONTROL_PLANE_SQLITE_SCHEMA).toContain(WORK_STEPS_SQLITE_SCHEMA);
  });

  test("setup and openscout-discovery export PROJECT_AGENT_INSTRUCTION_CANDIDATES", () => {
    expect(DISCOVERY_CANDIDATES[0]).toBe("AGENTS.md");
    expect(SETUP_CANDIDATES).toBe(DISCOVERY_CANDIDATES);
  });

  test("bundling @openscout/runtime/schema-sql drags in zero heavy dependencies", async () => {
    const output = await bundleImport("@openscout/runtime/schema-sql", "CONTROL_PLANE_SQLITE_SCHEMA");
    expect(output).toContain("CREATE TABLE IF NOT EXISTS nodes");
    for (const dep of HEAVY_DEPENDENCIES) {
      expect(output).not.toContain(dep);
    }
  });

  test("bundling leaf subpaths drags in zero heavy dependencies", async () => {
    const cleanCases: Array<[string, string]> = [
      ["@openscout/runtime/local-config", "loadLocalConfig"],
      ["@openscout/runtime/openscout-discovery", "PROJECT_AGENT_INSTRUCTION_CANDIDATES"],
      ["@openscout/runtime/claude-session-records", "resolveClaudeSessionRecordsDirectory"],
      ["@openscout/runtime/repo-diff", "getRepoDiffSnapshot"],
      ["@openscout/runtime/session-attention", "projectSessionAttention"],
      ["@openscout/runtime/continuation", "normalizeContinuationLevel"],
      ["@openscout/runtime/computer-use/window-layout", "WINDOW_SLOTS"],
      ["@openscout/runtime/provider-telemetry-bootstrap", "ensureProviderTelemetryBootstrap"],
      ["@openscout/runtime/knowledge", "SQLiteKnowledgeStore"],
      ["@openscout/runtime/provisional-agent-names", "resolveProjectProvisionalAgentName"],
    ];

    for (const [specifier, exportName] of cleanCases) {
      const output = await bundleImport(specifier, exportName);
      for (const dep of HEAVY_DEPENDENCIES) {
        expect(output, `${specifier} should not pull in ${dep}`).not.toContain(dep);
      }
    }

    const brokerClientCases: Array<[string, string]> = [
      ["@openscout/runtime/computer-use/window-manager", "matchWindows"],
      ["@openscout/runtime/mesh-rendezvous", "resolveMeshRendezvousPublishConfig"],
    ];
    const nonZodHeavy = HEAVY_DEPENDENCIES.filter((dep) => dep !== "zod");
    for (const [specifier, exportName] of brokerClientCases) {
      const output = await bundleImport(specifier, exportName);
      for (const dep of nonZodHeavy) {
        expect(output, `${specifier} should not pull in ${dep}`).not.toContain(dep);
      }
    }
  });
});
