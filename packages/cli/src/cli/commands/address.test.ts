import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readA2AExposureStore } from "@openscout/runtime";
import { createScoutCommandContext } from "../context.ts";
import { runAddressCommand } from "./address.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openscout-expose-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function captureContext(outputMode: "plain" | "json" = "json") {
  const chunks: string[] = [];
  const ctx = createScoutCommandContext({
    outputMode,
    stdout: (s: string) => { chunks.push(s); },
  });
  return { ctx, output: () => chunks.join("") };
}

describe("scout address CLI", () => {
  test("dry-run validates policy and previews canonical URL without writing or calling the network", async () => {
    const dir = makeTempDir();
    let networkCalled = false;
    const { ctx, output } = captureContext("json");

    await runAddressCommand(
      ctx,
      ["reviewer", "--scope", "team", "--team", "acme", "--posture", "read-only", "--dry-run"],
      {
        storeOptions: { supportDirectory: dir },
        workloadOptions: { supportDirectory: dir },
        fetchImpl: (async () => {
          networkCalled = true;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      },
    );

    const parsed = JSON.parse(output()) as Record<string, unknown>;
    expect(parsed.dryRun).toBe(true);
    expect(parsed.canonicalUrl).toBe("https://a2a.openscout.app/t/acme/reviewer");
    expect(parsed.edgeSync).toBe("upsert");
    expect(networkCalled).toBe(false);
    expect(readA2AExposureStore({ supportDirectory: dir })).toEqual({});
  });

  test("set persists local policy with immutable wl_ id and syncs to authenticated control API", async () => {
    const dir = makeTempDir();
    const calls: Array<{ method: string; url: string; auth: string | null; body: unknown }> = [];
    const { ctx, output } = captureContext("json");

    await runAddressCommand(
      ctx,
      ["reviewer", "--scope", "team", "--team", "acme", "--posture", "read-only", "--card", "members"],
      {
        storeOptions: { supportDirectory: dir },
        workloadOptions: { supportDirectory: dir },
        hostCredential: async () => ({ token: "osbr_host_123", relayOrigin: "https://mcp.openscout.app" }),
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          calls.push({
            method: init?.method ?? "GET",
            url: String(input),
            auth: headers.get("authorization"),
            body: init?.body ? JSON.parse(String(init.body)) : undefined,
          });
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
      },
    );

    const parsed = JSON.parse(output()) as { policy: { workloadId: string }; canonicalUrl: string };
    expect(parsed.policy.workloadId).toMatch(/^wl_/);
    expect(parsed.canonicalUrl).toBe("https://a2a.openscout.app/t/acme/reviewer");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.url).toBe(`https://mcp.openscout.app/v1/a2a/admin/targets/${parsed.policy.workloadId}`);
    expect(calls[0]?.auth).toBe("Bearer osbr_host_123");

    // Unlist cleans up local store and calls DELETE on control plane
    const { ctx: revokeCtx } = captureContext("json");
    await runAddressCommand(revokeCtx, ["unlist", "reviewer"], {
      storeOptions: { supportDirectory: dir },
      workloadOptions: { supportDirectory: dir },
      hostCredential: async () => ({ token: "osbr_host_123", relayOrigin: "https://mcp.openscout.app" }),
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          method: init?.method ?? "GET",
          url: String(input),
          auth: new Headers(init?.headers).get("authorization"),
          body: undefined,
        });
        return Response.json({ revoked: true });
      }) as unknown as typeof fetch,
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]?.method).toBe("DELETE");
    expect(readA2AExposureStore({ supportDirectory: dir })).toEqual({});
  });

  test("rejects owner-scoped public card visibility fail-closed", async () => {
    const dir = makeTempDir();
    const { ctx } = captureContext("json");
    await expect(
      runAddressCommand(
        ctx,
        ["helper", "--scope", "owner", "--owner", "alice", "--card", "public", "--dry-run"],
        { storeOptions: { supportDirectory: dir }, workloadOptions: { supportDirectory: dir } },
      ),
    ).rejects.toThrow(/public cardVisibility/);
  });
});
