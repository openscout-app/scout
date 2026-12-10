import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createScoutCommandContext } from "../context.ts";
import { parseServerTlsArgs, runServerTlsCommand } from "./server-tls.ts";

describe("scout server tls CLI", () => {
  test("parses subcommands and flags and rejects unknown flags", () => {
    expect(parseServerTlsArgs(["provision", "--ip", "100.115.12.115", "--staging", "--dry-run", "--force"])).toMatchObject({
      action: "provision",
      ipv4: "100.115.12.115",
      staging: true,
      dryRun: true,
      force: true,
    });
    expect(parseServerTlsArgs(["status", "--check-dns"])).toMatchObject({ action: "status", checkDns: true });
    expect(parseServerTlsArgs(["revoke"])).toMatchObject({ action: "revoke" });
    expect(() => parseServerTlsArgs(["bogus"])).toThrow();
    expect(() => parseServerTlsArgs(["provision", "--ip"])).toThrow();
    expect(() => parseServerTlsArgs(["provision", "--nope"])).toThrow();
  });

  test("reports unconfigured status and supports --dry-run preview without credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-server-tls-cli-"));
    try {
      const statusLines: string[] = [];
      const statusCtx = createScoutCommandContext({
        cwd: dir,
        env: {},
        stdout: (line) => statusLines.push(line),
        stderr: () => undefined,
        isTty: false,
      });
      await runServerTlsCommand(statusCtx, ["status"], { supportDirectory: dir });
      expect(statusLines.join("\n")).toContain("Local HTTPS: not configured");

      const dryLines: string[] = [];
      const dryCtx = createScoutCommandContext({
        cwd: dir,
        env: {},
        stdout: (line) => dryLines.push(line),
        stderr: () => undefined,
        isTty: false,
      });
      await runServerTlsCommand(dryCtx, ["provision", "--ip", "127.0.0.1", "--dry-run", "--node-id", "node-1"], {
        supportDirectory: dir,
      });
      expect(dryLines.join("\n")).toContain("Dry run");
      expect(dryLines.join("\n")).toContain("local.oscout.net");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
