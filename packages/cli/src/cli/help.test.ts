import { describe, expect, test } from "bun:test";

import { runScoutDiscovery } from "./discovery.ts";
import { renderScoutHelp } from "./help.ts";

describe("renderScoutHelp", () => {
  test("documents the operator loop, lifecycle, and routing model", () => {
    const help = renderScoutHelp("0.2.99", true);

    expect(help).toContain("Fast path:");
    expect(help).toContain("Orientation (only when route or sender is unclear):");
    expect(help).toContain("scout search index");
    expect(help).toContain("scout search query");
    expect(help).toContain("scout search status");
    expect(help).toContain("Lifecycle:");
    expect(help).toContain("one target -> DM");
    expect(help).toContain("independent task and receipt per target");
    expect(help).toContain("File-backed input:");
    expect(help).toContain("--prompt-file");
    expect(help).toContain("unknown flags are errors");
    expect(help).toContain("Project targets:");
    expect(help).toContain("scout ask --project ../talkie");
    expect(help).toContain("scout ask --harness codex");
    expect(help).toContain("broker chooses the worker");
    expect(help).toContain("reply --ref <task>");
    expect(help).toContain("Doctor flags:");
    expect(help).toContain("scout doctor --fix --yes");
    expect(help).toContain("scout providers usage");
    expect(help).toContain("scout providers map");
    expect(help).toContain("MCP parity:");
    expect(help).toContain("scout card create");
  });
});

test("default help leads with core verbs and keeps internal tools in --detail", () => {
  const help = renderScoutHelp("test");
  expect(help.split("\n").length).toBeLessThan(36);
  expect(help).toContain("Core:");
  expect(help).toContain("Inspect:");
  expect(help).toContain("Manage:");
  expect(help).toContain('scout -p "<prompt>"');
  expect(help.indexOf("  ask")).toBeGreaterThan(-1);
  expect(help.indexOf("  ask")).toBeLessThan(help.indexOf("  status"));
  expect(help.indexOf("  status")).toBeLessThan(help.indexOf("  doctor"));
  expect(help).toContain("  search");
  expect(help).toContain("  radar");
  expect(help).toContain("scout peek");
  expect(help).toContain("scout latest");
  expect(help).toContain("scout hosts");
  expect(help).toContain("  show");
  expect(help).toContain("  mcp");
  expect(help).toContain("Domains (scout <domain> --help):");
  expect(help).toContain("agent · address");
  expect(help).toContain("  update");
  expect(help).toContain("  desktop");
  expect(help).not.toContain("quarantine");
  expect(help).toContain("scout help --detail");
  expect(help).toContain("scout <command> --help");
  expect(help).toContain("doctor");
  expect(help).toContain("feedback");
  for (const detail of [false, true]) {
    const output = renderScoutHelp("test", detail);
    expect(output).toContain("https://openscout.app/install.md");
    expect(output).toContain("https://openscout.app/docs/quickstart");
    expect(output).toContain("Troubleshooting: scout doctor");
  }
});


test("news uses FYI and help never teaches positional recipients", () => {
  const help = renderScoutHelp(undefined, true);
  expect(help).toContain('scout ask --operator --fyi "Ready to review"');
  expect(help).not.toContain("scout @agent");
  expect(help).not.toContain("current ask state");
});

test("grouped detail help includes work swarms and every primary command", () => {
  const compact = renderScoutHelp("test", false);
  expect(compact).toContain("  work");
  expect(compact).toContain("scout work --swarm");

  const detail = renderScoutHelp("test", true);
  for (const heading of [
    "Coordinate & Swarms:",
    "Observe & Inspect:",
    "Communication & Artifacts:",
    "Crew, Sessions & Worktrees:",
    "Automation, Boards & Desktop:",
    "Setup, Mesh & Runtime:",
  ]) {
    expect(detail).toContain(heading);
  }
  expect(detail).not.toContain("  Other:\n");
});

test("runScoutDiscovery handles top-level --help/-h/--detail directly without swallowing subcommand or version help", async () => {
  for (const argv of [
    ["--help"],
    ["-h"],
    ["--help", "--detail"],
    ["--detail", "--help"],
    ["relay", "--help"],
    ["--instance", "dev", "--help"],
  ]) {
    const out: string[] = [];
    const handled = await runScoutDiscovery(argv, "test", { PATH: "" }, (s) => out.push(s));
    expect(handled, argv.join(" ")).toBe(true);
    expect(out).toHaveLength(1);
    if (argv.includes("--detail")) {
      expect(out[0]).toContain("Coordinate & Swarms:");
    } else {
      expect(out[0]).toContain("scout test — coordinate local AI agents");
      expect(out[0]!.split("\n").length).toBeLessThan(36);
    }
  }

  // Subcommand help, --version --help, unknown flags, and post-separator tokens stay outside top-level discovery.
  for (const argv of [
    ["doctor", "--help"],
    ["ask", "--help"],
    ["brief", "--help"],
    ["--version", "--help"],
    ["--help", "--version"],
    ["--help", "--unknown"],
    ["--help", "--", "extra"],
    ["--detail"],
  ]) {
    const out: string[] = [];
    const handled = await runScoutDiscovery(argv, "test", { PATH: "" }, (s) => out.push(s));
    expect(handled, argv.join(" ")).toBe(false);
    expect(out).toEqual([]);
  }
});
