import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScoutComputerClient } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { runComputerVerifyCommand } from "./computer-verify.ts";

function createTestContext(cwd: string, mode: "text" | "json" = "text") {
  const texts: string[] = [];
  const values: unknown[] = [];
  const context = {
    cwd,
    env: {},
    output: {
      mode,
      writeText(text: string) {
        texts.push(text);
      },
      writeValue(value: unknown, format?: (v: unknown) => string) {
        values.push(value);
        if (mode === "text" && format) texts.push(format(value));
      },
    },
  } as unknown as ScoutCommandContext;
  return { context, texts, values };
}

function createFakeClient(opts: {
  ocrText?: string;
  initialConsent?: "active" | "pending";
  pendingPollsBeforeActive?: number;
  refuseConsent?: boolean;
  disconnected?: boolean;
  snapshotSourceFile: string;
}) {
  const calls: Array<{ method: string; args: unknown }> = [];
  let statusPolls = 0;

  const client = ({
    async status() {
      calls.push({ method: "status", args: {} });
      return {
        source: "scout-computer",
        available: !opts.disconnected,
        agentConnected: !opts.disconnected,
        driveState: "idle",
        activeLeaseId: null,
        permissions: { accessibility: "granted", screenRecording: "granted" },
      };
    },
    async driveStatus() {
      calls.push({ method: "driveStatus", args: {} });
      statusPolls += 1;
      if (opts.refuseConsent) {
        return {
          connected: true,
          state: "idle",
          leases: [{ leaseId: "lease-1", status: "cancelled", consent: "refused" } as never],
        };
      }
      const ready = statusPolls >= (opts.pendingPollsBeforeActive ?? 1);
      return {
        connected: true,
        state: ready ? "driving" : "idle",
        leases: [{ leaseId: "lease-1", status: ready ? "driving" : "pending", consent: ready ? "active" : "pending" } as never],
      };
    },
    async driveBegin(args) {
      calls.push({ method: "driveBegin", args });
      return {
        source: "scout-computer",
        ok: true,
        action: "drive_begin",
        leaseId: "lease-1",
        data: { consent: opts.initialConsent ?? "active", driveToken: "tok-secret-1" },
        at: 1000,
      };
    },
    async driveNote(args) {
      calls.push({ method: "driveNote", args });
      return { source: "scout-computer", ok: true, action: "drive_note", leaseId: args.leaseId, at: 1000 };
    },
    async driveRelease(args) {
      calls.push({ method: "driveRelease", args });
      return { source: "scout-computer", ok: true, action: "drive_release", leaseId: args.leaseId, at: 1000 };
    },
    async layerOpen(args) {
      calls.push({ method: "layerOpen", args });
      return {
        source: "scout-computer",
        ok: true,
        action: "layer_open",
        leaseId: args?.leaseId,
        data: { screenId: "screen-42", pip: args?.pip ? "on" : "off" },
        at: 1000,
      };
    },
    async layerClose(args) {
      calls.push({ method: "layerClose", args });
      return { source: "scout-computer", ok: true, action: "layer_close", leaseId: args?.leaseId, at: 1000 };
    },
    async layerSnapshot(args) {
      calls.push({ method: "layerSnapshot", args });
      return {
        source: "scout-computer",
        ok: true,
        action: "layer_snapshot",
        leaseId: args?.leaseId,
        outputPath: opts.snapshotSourceFile,
        at: 1000,
      };
    },
    async act(args) {
      calls.push({ method: "act", args });
      if ((args.kind === "key" || args.kind === "type" || args.kind === "ocr") && !args.target?.bundleId && !args.target?.pid) {
        return {
          source: "scout-computer",
          ok: false,
          action: args.kind,
          error: `Every ${args.kind} needs target.bundleId or target.pid`,
          at: 1000,
        };
      }
      if (args.kind === "ocr") {
        return {
          source: "scout-computer",
          ok: true,
          action: "ocr",
          leaseId: args.leaseId,
          data: { text: opts.ocrText ?? "OpenScout Computer\nOn the Mac\nInstall Scout" },
          at: 1000,
        };
      }
      return { source: "scout-computer", ok: true, action: args.kind, leaseId: args.leaseId, at: 1000 };
    },
  } satisfies Partial<ScoutComputerClient>) as unknown as ScoutComputerClient;

  return { client, calls };
}

describe("scout computer verify", () => {
  test("runs off-screen Agent Space verification, copies snapshots, asserts OCR, closes cleanly, and publishes Show receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scua-verify-pass-"));
    try {
      const snapSrc = join(dir, "raw-snap.png");
      writeFileSync(snapSrc, "fake-png-bytes");
      const outDir = join(dir, "proof");
      const { client, calls } = createFakeClient({
        initialConsent: "pending",
        pendingPollsBeforeActive: 2,
        snapshotSourceFile: snapSrc,
      });
      const { context, texts } = createTestContext(dir, "text");
      const showCalls: Array<{ paths: string[]; title: string }> = [];

      await runComputerVerifyCommand(
        context,
        [
          "--url", "https://openscout.app/computer",
          "--expect", "OpenScout Computer",
          "--expect", "On the Mac",
          "--forbid", "404 Not Found",
          "--scroll", "1",
          "--out", outDir,
          "--show",
        ],
        client,
        {
          sleep: async () => {},
          publishShow: async (opts) => {
            showCalls.push({ paths: opts.paths, title: opts.title });
            return "http://127.0.0.1:43120/show/verify-pass-1";
          },
        },
      );

      // Opened Agent Space off-screen with pip=false and scoped driveToken
      const layerOpenCall = calls.find((c) => c.method === "layerOpen");
      expect(layerOpenCall?.args).toMatchObject({
        leaseId: "lease-1",
        driveToken: "tok-secret-1",
        apps: ["com.apple.Safari"],
        pip: false,
      });

      // Closed Agent Space and released lease with done outcome
      expect(calls.some((c) => c.method === "layerClose")).toBe(true);
      const releaseCall = calls.find((c) => c.method === "driveRelease");
      expect(releaseCall?.args).toMatchObject({ leaseId: "lease-1", outcome: "done" });

      // Copied both snapshots and wrote verify-report.json + VERIFY.md
      expect(existsSync(join(outDir, "01-initial.png"))).toBe(true);
      expect(existsSync(join(outDir, "02-scroll-1.png"))).toBe(true);
      expect(existsSync(join(outDir, "VERIFY.md"))).toBe(true);
      const report = JSON.parse(readFileSync(join(outDir, "verify-report.json"), "utf8"));
      expect(report.ok).toBe(true);
      expect(report.verdict).toBe("PASS");
      expect(report.assertionsPassed).toBe(3);
      expect(report.assertionsFailed).toBe(0);
      expect(report.showUrl).toBe("http://127.0.0.1:43120/show/verify-pass-1");

      // Published screenshots + VERIFY.md to Scout Show
      expect(showCalls).toHaveLength(1);
      expect(showCalls[0]!.title).toContain("[PASS]");
      expect(showCalls[0]!.paths.length).toBe(3);
      expect(texts.join("\n")).toContain("PASS:");
      expect(texts.join("\n")).toContain("http://127.0.0.1:43120/show/verify-pass-1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("tears down Agent Space and publishes FAIL receipt when an assertion fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scua-verify-fail-"));
    try {
      const snapSrc = join(dir, "raw-snap.png");
      writeFileSync(snapSrc, "fake-png-bytes");
      const outDir = join(dir, "proof-fail");
      const { client, calls } = createFakeClient({
        ocrText: "Application error: unhandled exception",
        snapshotSourceFile: snapSrc,
      });
      const { context } = createTestContext(dir, "json");
      let publishedTitle = "";

      await expect(
        runComputerVerifyCommand(
          context,
          [
            "--url", "https://openscout.app/computer",
            "--expect", "OpenScout Computer",
            "--forbid", "Application error",
            "--out", outDir,
            "--show",
          ],
          client,
          {
            sleep: async () => {},
            publishShow: async (opts) => {
              publishedTitle = opts.title;
              return "http://127.0.0.1:43120/show/verify-fail-1";
            },
          },
        ),
      ).rejects.toBeInstanceOf(ScoutCliError);

      // Guaranteed teardown even on assertion failure
      expect(calls.some((c) => c.method === "layerClose")).toBe(true);
      expect(calls.find((c) => c.method === "driveRelease")?.args).toMatchObject({ outcome: "failed" });
      expect(publishedTitle).toContain("[FAIL]");

      const report = JSON.parse(readFileSync(join(outDir, "verify-report.json"), "utf8"));
      expect(report.ok).toBe(false);
      expect(report.verdict).toBe("FAIL");
      expect(report.assertionsFailed).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loads declarative JSON verification plans via --plan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scua-verify-plan-"));
    try {
      const snapSrc = join(dir, "raw-snap.png");
      writeFileSync(snapSrc, "fake-png-bytes");
      const planFile = join(dir, "plan.json");
      writeFileSync(
        planFile,
        JSON.stringify({
          title: "Custom Native App Check",
          bundleId: "com.apple.TextEdit",
          pip: false,
          steps: [
            { kind: "type", text: "Hello Agent Space" },
            { kind: "snapshot", name: "after-type" },
            { kind: "ocr" },
            { kind: "assert-text", contains: "Hello Agent Space" },
          ],
        }),
      );
      const { client, calls } = createFakeClient({
        ocrText: "Hello Agent Space",
        snapshotSourceFile: snapSrc,
      });
      const { context } = createTestContext(dir, "text");

      await runComputerVerifyCommand(
        context,
        ["--plan", planFile, "--out", join(dir, "out")],
        client,
        { sleep: async () => {} },
      );

      expect(calls.find((c) => c.method === "layerOpen")?.args).toMatchObject({ apps: ["com.apple.TextEdit"] });
      expect(existsSync(join(dir, "out", "after-type.png"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails cleanly when Scout Computer host is disconnected", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scua-verify-disc-"));
    try {
      const { client } = createFakeClient({ disconnected: true, snapshotSourceFile: "" });
      const { context } = createTestContext(dir, "text");
      await expect(
        runComputerVerifyCommand(context, ["--url", "https://openscout.app"], client, { sleep: async () => {} }),
      ).rejects.toThrow("disconnected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a lease the operator stopped is over, though its consent still reads active", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scua-verify-stopped-"));
    try {
      const { client, calls } = createFakeClient({ initialConsent: "pending", snapshotSourceFile: "" });
      client.driveStatus = async () => ({
        connected: true, state: "idle",
        leases: [{ leaseId: "lease-1", status: "cancelled", consent: "active", endReason: "operator_stop" }],
      });
      const { context } = createTestContext(dir, "text");
      await expect(
        runComputerVerifyCommand(context, ["--url", "https://openscout.app"], client, { sleep: async () => {} }),
      ).rejects.toThrow("The operator stopped this lease.");
      expect(calls.some((call) => call.method === "layerOpen")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
