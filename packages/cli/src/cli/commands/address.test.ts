import { required } from "../errors.ts";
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
    rmSync(required(tempDirs.pop(), "tempDirs.pop()"), { recursive: true, force: true });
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

    const inspect = captureContext();
    const local = { storeOptions: { supportDirectory: dir }, hostCredential: async () => { throw new Error("unexpected edge access"); } };
    await runAddressCommand(inspect.ctx, ["reviewer"], local);
    expect(JSON.parse(inspect.output()).policy.workloadId).toBe(parsed.policy.workloadId);
    await expect(runAddressCommand(inspect.ctx, ["ls"], local)).rejects.toThrow(/Unknown address/);
    await expect(runAddressCommand(inspect.ctx, ["reviewer", "extra", "--scope", "global"], local)).rejects.toThrow(/Usage/);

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

  test("supports approve-on-effect posture and peer invite create/list/redeem/revoke lifecycle", async () => {
    const dir = makeTempDir();
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      if (method === "PUT" && url.includes("/v1/a2a/admin/targets/")) {
        return Response.json({ ok: true });
      }
      if (method === "POST" && url.endsWith("/v1/a2a/admin/invites")) {
        return Response.json({
          invite: {
            inviteId: "a2ainv_123",
            workloadId: body.workloadId,
            agentId: "reviewer",
            canonicalUrl: "https://a2a.openscout.app/@alice/reviewer",
            workloadUrl: `https://a2a.openscout.app/w/${body.workloadId}`,
            allowedActions: body.allowedActions,
            maxUses: body.maxUses ?? 1,
            useCount: 0,
            note: body.note ?? null,
            expiresAt: null,
            grantExpiresAt: null,
            revokedAt: null,
            createdAt: "2026-12-12T10:00:00.000Z",
          },
          token: "ai_abcdefghijklmnopqrstuvwxyz0123456789",
          redeemPath: "/v1/a2a/invites/redeem",
        });
      }
      if (method === "POST" && url.endsWith("/v1/a2a/invites/redeem")) {
        return Response.json({
          ok: true,
          inviteId: "a2ainv_123",
          workloadId: "wl_11111111111111111111111111111111",
          agentId: "reviewer",
          canonicalUrl: "https://a2a.openscout.app/@alice/reviewer",
          workloadUrl: "https://a2a.openscout.app/w/wl_11111111111111111111111111111111",
          principalId: "wag:https://id.openscout.app/peer-2",
          allowedActions: ["discover", "request"],
          expiresAt: null,
        });
      }
      if (method === "DELETE" && url.endsWith("/v1/a2a/admin/invites/a2ainv_123")) {
        return Response.json({ ok: true, revoked: true });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const deps = {
      storeOptions: { supportDirectory: dir },
      workloadOptions: { supportDirectory: dir },
      hostCredential: async () => ({ token: "osbr_host_123", relayOrigin: "https://mcp.openscout.app" }),
      fetchImpl,
    };

    const setCap = captureContext("json");
    await runAddressCommand(
      setCap.ctx,
      ["set", "reviewer", "--scope", "owner", "--owner", "alice", "--posture", "approve-on-effect"],
      deps,
    );
    expect(JSON.parse(setCap.output()).policy.posture).toBe("approve-on-effect");

    const createCap = captureContext("json");
    await runAddressCommand(
      createCap.ctx,
      ["invite", "create", "reviewer", "--actions", "discover,request", "--max-uses", "3", "--note", "Design partner"],
      deps,
    );
    const created = JSON.parse(createCap.output());
    expect(created.invite.inviteId).toBe("a2ainv_123");
    expect(created.token).toMatch(/^ai_/);

    const dryRedeemCallsBefore = calls.length;
    const dryRedeemCap = captureContext("json");
    await runAddressCommand(
      dryRedeemCap.ctx,
      ["invite", "redeem", created.token, "--principal", "wag:https://id.openscout.app/peer-2", "--dry-run"],
      deps,
    );
    expect(calls.length).toBe(dryRedeemCallsBefore);
    expect(dryRedeemCap.output()).not.toContain(created.token);
    expect(JSON.parse(dryRedeemCap.output()).dryRun).toBe(true);

    const redeemCap = captureContext("json");
    await runAddressCommand(
      redeemCap.ctx,
      ["invite", "redeem", created.token, "--principal", "wag:https://id.openscout.app/peer-2"],
      deps,
    );
    expect(JSON.parse(redeemCap.output()).ok).toBe(true);

    const revokeCap = captureContext("json");
    await runAddressCommand(revokeCap.ctx, ["invite", "revoke", "a2ainv_123"], deps);
    expect(JSON.parse(revokeCap.output()).revoked).toBe(true);
  });
});

test("local approval controls validate before requesting and send only the selected decision", async () => {
  const calls: unknown[] = [];
  const deps = {
    brokerRequest: async <T,>(_base: string, path: string, options?: { body?: unknown; method?: string; redirect?: RequestRedirect }) => {
      expect(options?.redirect).toBe("error");
      calls.push([path, options?.method ?? "GET", options?.body]);
      return { approvals: [], approval: { status: "approved" } } as T;
    },
  };
  const ctx = createScoutCommandContext({
    env: { OPENSCOUT_BROKER_URL: "http://127.0.0.1:43110" },
    outputMode: "json",
    stdout: () => {},
  });
  await expect(runAddressCommand(ctx, ["approvals", "--status", "typo"], deps)).rejects.toThrow(/Usage/);
  await expect(runAddressCommand(ctx, ["deny", "x", "y"], deps)).rejects.toThrow(/Usage/);
  await runAddressCommand(ctx, ["approvals"], deps);
  await runAddressCommand(ctx, ["approvals", "--status", "all"], deps);
  for (const decision of ["approve", "deny"]) {
    await runAddressCommand(ctx, [decision, "x/y", "--note", "reviewed"], deps);
  }
  expect(calls).toEqual([
    ["/v1/a2a/approvals?status=pending", "GET", undefined],
    ["/v1/a2a/approvals?status=all", "GET", undefined],
    ["/v1/a2a/approvals/x%2Fy/decide", "POST", { decision: "approve", note: "reviewed" }],
    ["/v1/a2a/approvals/x%2Fy/decide", "POST", { decision: "deny", note: "reviewed" }],
  ]);

  // Non-loopback OPENSCOUT_BROKER_URL must fail closed before contacting brokerRequest.
  let remoteCalled = false;
  const remoteCtx = createScoutCommandContext({
    env: { OPENSCOUT_BROKER_URL: "https://remote-broker.example" },
    outputMode: "json",
    stdout: () => {},
  });
  const remoteDeps = {
    brokerRequest: async <T,>() => {
      remoteCalled = true;
      return {} as T;
    },
  };
  await expect(runAddressCommand(remoteCtx, ["approvals"], remoteDeps)).rejects.toThrow(/non-loopback/);
  await expect(runAddressCommand(remoteCtx, ["approve", "apr_1"], remoteDeps)).rejects.toThrow(/non-loopback/);
  await expect(runAddressCommand(remoteCtx, ["deny", "apr_1"], remoteDeps)).rejects.toThrow(/non-loopback/);
  expect(remoteCalled).toBe(false);

  // Edge-only read commands must not suggest unsupported --local-only / --dry-run flags when bridge credentials are absent.
  const noCredDarwin = { hostCredential: async () => null, platform: "darwin" as const };
  await expect(runAddressCommand(ctx, ["team", "list"], noCredDarwin)).rejects.toThrow(/scout mesh bridge connect` first\.$/);
  await expect(runAddressCommand(ctx, ["invite", "list"], noCredDarwin)).rejects.toThrow(/scout mesh bridge connect` first\.$/);
  const noCredLinux = { hostCredential: async () => null, platform: "linux" as const };
  await expect(runAddressCommand(ctx, ["team", "list"], noCredLinux)).rejects.toThrow(/mode-0600 bridge token file.*scout mesh bridge --help/);
  await expect(runAddressCommand(ctx, ["team", "list"], noCredLinux)).rejects.not.toThrow(/mesh bridge connect/);
  await expect(runAddressCommand(ctx, ["set", "bot", "--scope", "team", "--team", "lab"], {
    ...noCredDarwin,
    storeOptions: { supportDirectory: makeTempDir() },
    workloadOptions: { supportDirectory: makeTempDir() },
  })).rejects.toThrow(/--local-only.*--dry-run/);
});
