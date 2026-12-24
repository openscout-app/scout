import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readCodexDesktopConfig,
  withLeasedComposerCall,
} from "./computer-agent-composer.js";

describe("withLeasedComposerCall", () => {
  test("acquires drive.begin with ComputerDriveLease.leaseId, attaches lease credentials, and releases on success", async () => {
    const calls: Array<{ method: string; params: Record<string, string> }> = [];
    let closed = false;

    const value = await withLeasedComposerCall(
      {
        bundleId: "com.openai.codex",
        tiers: "read,act",
        task: "Send Scout steer message",
        openAgentConnection: () => ({
          call: async (method, params = {}) => {
            calls.push({ method, params });
            if (method === "drive.begin") {
              return {
                ok: true,
                result: {
                  status: "active",
                  consent: "active",
                  lease: JSON.stringify({ leaseId: "lease-123", status: "active" }),
                  leaseSecret: "sec-456",
                },
              };
            }
            if (method === "composer.send") {
              return { ok: true, result: { status: "submitted" } };
            }
            return { ok: true, result: { status: "released" } };
          },
          close: () => {
            closed = true;
          },
        }),
      },
      async (invoke) => invoke("composer.send", { bundleId: "com.openai.codex", text: "steer" }),
    );

    expect(value.ok).toBe(true);
    expect(closed).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["drive.begin", "composer.send", "drive.release"]);
    expect(calls[0]?.params).toMatchObject({
      targets: "com.openai.codex",
      tiers: "read,act",
      screen: "live",
    });
    expect(calls[1]?.params).toMatchObject({
      bundleId: "com.openai.codex",
      text: "steer",
      leaseId: "lease-123",
      leaseSecret: "sec-456",
    });
    expect(calls[2]?.params).toEqual({
      leaseId: "lease-123",
      outcome: "done",
    });
  });

  test("refuses pending consent without running composer action and releases pending lease as cancelled", async () => {
    const calls: Array<{ method: string; params: Record<string, string> }> = [];
    let closed = false;
    let actionInvoked = false;

    await expect(
      withLeasedComposerCall(
        {
          bundleId: "com.openai.codex",
          tiers: "read,act",
          task: "Send Scout steer message",
          openAgentConnection: () => ({
            call: async (method, params = {}) => {
              calls.push({ method, params });
              if (method === "drive.begin") {
                return {
                  ok: true,
                  result: {
                    status: "pending",
                    consent: "pending",
                    lease: JSON.stringify({ leaseId: "lease-pending-1", status: "pending" }),
                    leaseSecret: "sec-pending",
                  },
                };
              }
              return { ok: true, result: {} };
            },
            close: () => {
              closed = true;
            },
          }),
        },
        async () => {
          actionInvoked = true;
          return "never";
        },
      ),
    ).rejects.toThrow(/consent or allowance is required/iu);

    expect(actionInvoked).toBe(false);
    expect(closed).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["drive.begin", "drive.release"]);
    expect(calls[1]?.params).toEqual({
      leaseId: "lease-pending-1",
      outcome: "cancelled",
    });
  });

  test("releases active lease with outcome=failed when callback throws", async () => {
    const calls: Array<{ method: string; params: Record<string, string> }> = [];
    let closed = false;

    await expect(
      withLeasedComposerCall(
        {
          bundleId: "com.anthropic.claudefordesktop",
          tiers: "read",
          task: "Inspect composer",
          openAgentConnection: () => ({
            call: async (method, params = {}) => {
              calls.push({ method, params });
              if (method === "drive.begin") {
                return {
                  ok: true,
                  result: {
                    status: "active",
                    consent: "active",
                    lease: JSON.stringify({ leaseId: "lease-err", status: "active" }),
                    leaseSecret: "sec-err",
                  },
                };
              }
              return { ok: true, result: {} };
            },
            close: () => {
              closed = true;
            },
          }),
        },
        async () => {
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");

    expect(closed).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["drive.begin", "drive.release"]);
    expect(calls[1]?.params).toEqual({
      leaseId: "lease-err",
      outcome: "failed",
    });
  });
});

describe("readCodexDesktopConfig", () => {
  test("parses followUpQueueMode and composerEnterBehavior from config.toml", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-cfg-"));
    try {
      writeFileSync(
        join(dir, "config.toml"),
        'model = "gpt-5"\nfollowUpQueueMode = "steer"\ncomposerEnterBehavior = "cmdIfMultiline"\n',
      );
      expect(await readCodexDesktopConfig(dir)).toEqual({
        followUpQueueMode: "steer",
        composerEnterBehavior: "cmdIfMultiline",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
