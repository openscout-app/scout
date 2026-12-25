import { describe, expect, test } from "bun:test";
import type { WorkloadGrantPrincipal } from "@openscout/protocol";

import { CoreHttpAdapter } from "./core-http-mcp.ts";
import { RuntimeHttpClient } from "./http-client.ts";
import { principalSchema } from "./identity.ts";

describe("mesh-extension workload_grant fail-closed boundary", () => {
  test("rejects workload_grant on CoreHttpAdapter so workloads cannot inherit local bridge authority", () => {
    const workloadPrincipal: WorkloadGrantPrincipal = {
      kind: "workload_grant",
      id: "wagiss_1234",
      issuer: "https://agents.anthropic.example/org/acme",
      subject: "agent/7f3d9as3",
      ownerKey: "owner:default",
      node: "default",
      agentId: "wag.0123456789abcdef0123456789abcdef",
    };

    expect(principalSchema.safeParse(workloadPrincipal).success).toBe(false);
    expect(() => new CoreHttpAdapter({
      principal: workloadPrincipal,
      client: new RuntimeHttpClient({
        brokerUrl: "http://127.0.0.1:43110",
        fetch: (async () => new Response("should not be called", { status: 500 })) as unknown as typeof fetch,
      }),
    })).toThrow();
  });
});
