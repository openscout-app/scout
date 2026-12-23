import { describe, expect, test } from "bun:test";

import {
  buildCliBoundariesBaseline,
  evaluateCliBoundaries,
  scanCliFileBoundaries,
  validateBaselineUpdate,
  type CliBoundariesScanResult,
} from "./check-cli-boundaries.ts";

function makeScan(entries: Array<{ file: string; source: string }>): CliBoundariesScanResult {
  const hits = entries.flatMap(({ file, source }) => scanCliFileBoundaries(file, source));
  const rules = [
    "workspace_escape",
    "lib_imports_surface",
    "mcp_imports_cli",
    "cli_imports_mcp",
    "command_imports_command",
    "hot_path_full_snapshot",
    "cold_start_heavy_import",
    "command_process_exit",
    "bare_service_file",
    "uncurated_runtime_import",
    "broker_service_importer",
  ] as const;
  const countsByRule = Object.fromEntries(rules.map((r) => [r, {} as Record<string, number>])) as Record<
    (typeof rules)[number],
    Record<string, number>
  >;
  for (const hit of hits) {
    countsByRule[hit.rule][hit.file] = (countsByRule[hit.rule][hit.file] ?? 0) + 1;
  }
  return { scannedFiles: entries.length, totalHits: hits.length, countsByRule, hits };
}

describe("check-cli-boundaries", () => {
  test("detects workspace escapes, layer inversions, hot-path full snapshots, cold-start heavy imports, process.exit, and bare service.ts", () => {
    const scan = makeScan([
      {
        file: "packages/cli/src/lib/core/foo/service.ts",
        source: `
          import { a } from "../../../../../runtime/src/secret.ts";
          import { b } from "../../../cli/version.ts";
        `,
      },
      {
        file: "packages/cli/src/cli/commands/ask.ts",
        source: `
          import { loadSpineScopedContext } from "../../lib/core/broker/spine-client.ts";
          import { helper } from "./wait.ts";
          import { mcpThing } from "../../mcp/providers-service.ts";
          process.exit(1);
        `,
      },
      {
        file: "packages/cli/src/statusline.ts",
        source: `import { applyOpenScoutInstanceEnvironment } from "@openscout/runtime/config";`,
      },
      {
        file: "packages/cli/src/mcp/tools.ts",
        source: `
          import { x } from "../cli/commands/radar.ts";
          import { raw } from "@openscout/runtime/broker-api";
          import { curated } from "@openscout/runtime/client";
          import { send } from "../lib/core/broker/service.ts";
        `,
      },
      {
        file: "packages/cli/src/mcp/types-only.ts",
        source: `
          import type { ScoutAskResult } from "../lib/core/broker/service.ts";
          import { type ScoutFlightRecord } from "../lib/core/broker/service.ts";
          import { resolveBrokerControlUrl } from "@openscout/runtime/config";
          import { applyOpenScoutInstanceEnvironment } from "@openscout/runtime/instance";
          import { createMeshPeerFetch } from "@openscout/runtime/mesh-peer-client";
        `,
      },
    ]);

    expect(scan.countsByRule.bare_service_file["packages/cli/src/lib/core/foo/service.ts"]).toBe(1);
    expect(scan.countsByRule.workspace_escape["packages/cli/src/lib/core/foo/service.ts"]).toBe(1);
    expect(scan.countsByRule.lib_imports_surface["packages/cli/src/lib/core/foo/service.ts"]).toBe(1);
    expect(scan.countsByRule.hot_path_full_snapshot["packages/cli/src/cli/commands/ask.ts"]).toBe(1);
    expect(scan.countsByRule.command_imports_command["packages/cli/src/cli/commands/ask.ts"]).toBe(1);
    expect(scan.countsByRule.cli_imports_mcp["packages/cli/src/cli/commands/ask.ts"]).toBe(1);
    expect(scan.countsByRule.command_process_exit["packages/cli/src/cli/commands/ask.ts"]).toBe(1);
    expect(scan.countsByRule.cold_start_heavy_import["packages/cli/src/statusline.ts"]).toBe(1);
    expect(scan.countsByRule.mcp_imports_cli["packages/cli/src/mcp/tools.ts"]).toBe(1);
    expect(scan.countsByRule.uncurated_runtime_import["packages/cli/src/mcp/tools.ts"]).toBe(1);
    expect(scan.countsByRule.broker_service_importer["packages/cli/src/mcp/tools.ts"]).toBe(1);
    expect(scan.countsByRule.uncurated_runtime_import["packages/cli/src/mcp/types-only.ts"]).toBeUndefined();
    expect(scan.countsByRule.broker_service_importer["packages/cli/src/mcp/types-only.ts"]).toBeUndefined();
  });

  test("shrink-only baseline fails on increases/new violations and passes on burn-down or renames", () => {
    const initial = makeScan([
      {
        file: "packages/cli/src/mcp/tools.ts",
        source: `import { x } from "../cli/commands/radar.ts";`,
      },
    ]);
    const baseline = buildCliBoundariesBaseline(initial);

    // Same state passes
    expect(evaluateCliBoundaries(initial, baseline).passed).toBe(true);

    // Burned down / renamed file passes with ratchet reduction note (never breaks concurrent PRs)
    const burned = makeScan([]);
    const burnedEval = evaluateCliBoundaries(burned, baseline);
    expect(burnedEval.passed).toBe(true);
    expect(burnedEval.ratchetReductions).toHaveLength(1);

    // New violation in a new file fails
    const regressed = makeScan([
      {
        file: "packages/cli/src/mcp/tools.ts",
        source: `import { x } from "../cli/commands/radar.ts";`,
      },
      {
        file: "packages/cli/src/mcp/new-tool.ts",
        source: `import { y } from "../cli/commands/peek.ts";`,
      },
    ]);
    const regressedEval = evaluateCliBoundaries(regressed, baseline);
    expect(regressedEval.passed).toBe(false);
    expect(regressedEval.violations[0]).toContain("packages/cli/src/mcp/new-tool.ts");

    // --update-baseline validation refuses increases by default and accepts shrink-only updates
    expect(validateBaselineUpdate(regressed, baseline).ok).toBe(false);
    expect(validateBaselineUpdate(burned, baseline).ok).toBe(true);
    expect(validateBaselineUpdate(regressed, baseline, { allowIncrease: true }).ok).toBe(true);
  });
});
