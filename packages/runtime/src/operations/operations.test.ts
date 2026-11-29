import { describe, expect, test } from "bun:test";
import * as z from "zod/v4";
import {
  defineOperation,
  dispatchOperationHttp,
  normalizeRoomParticipant,
  OperationError,
} from "./index.js";

describe("defineOperation and HTTP adapter", () => {
  const sampleGet = defineOperation({
    name: "sample.lookup",
    method: "GET",
    path: "/v1/sample/lookup",
    title: "Lookup Sample",
    summary: "Look up a sample record",
    description: "Look up one sample record by id and numeric limit.",
    input: z.object({
      id: z.string().min(1),
      limit: z.number().int().default(10),
      verbose: z.boolean().default(false),
    }),
    output: z.object({ ok: z.boolean() }),
  });

  const samplePost = defineOperation({
    name: "sample.create",
    method: "POST",
    path: "/v1/sample/lookup",
    title: "Create Sample",
    summary: "Create a sample record",
    description: "Create one sample record locally.",
    localOnly: true,
    input: z.object({
      title: z.string().min(1),
    }),
    output: z.object({ id: z.string() }),
  });

  test("derives mcpName and readOnly defaults cleanly", () => {
    expect(sampleGet.mcpName).toBe("sample_lookup");
    expect(sampleGet.annotations.readOnly).toBe(true);
    expect(samplePost.mcpName).toBe("sample_create");
    expect(samplePost.annotations.readOnly).toBe(false);
    expect(samplePost.localOnly).toBe(true);
  });

  test("dispatches GET with typed query coercion and POST with Zod validation", async () => {
    const replies: Array<{ status: number; payload: unknown }> = [];
    const sendJson = (_res: any, status: number, payload: unknown) => {
      replies.push({ status, payload });
    };

    const handledGet = await dispatchOperationHttp({
      method: "GET",
      url: new URL("http://127.0.0.1:43110/v1/sample/lookup?id=abc&limit=5&verbose=true"),
      request: {} as any,
      response: {} as any,
      operations: [sampleGet, samplePost],
      handlers: {
        "sample.lookup": async (input) => ({ ok: true, received: input }),
      },
      denyRemoteMutation: () => false,
      readBody: async () => ({} as any),
      sendJson,
    });
    expect(handledGet).toBe(true);
    expect(replies[0]).toEqual({
      status: 200,
      payload: { ok: true, received: { id: "abc", limit: 5, verbose: true } },
    });

    const handledBadPost = await dispatchOperationHttp({
      method: "POST",
      url: new URL("http://127.0.0.1:43110/v1/sample/lookup"),
      request: {} as any,
      response: {} as any,
      operations: [sampleGet, samplePost],
      handlers: {
        "sample.create": async () => ({ id: "1" }),
      },
      denyRemoteMutation: () => false,
      readBody: async () => ({ title: "" } as any),
      sendJson,
    });
    expect(handledBadPost).toBe(true);
    expect(replies[1]?.status).toBe(400);
    expect((replies[1]?.payload as any).error).toBe("invalid_input");

    const handledForwarded = await dispatchOperationHttp({
      method: "POST",
      url: new URL("http://127.0.0.1:43110/v1/sample/lookup"),
      request: {} as any,
      response: {} as any,
      operations: [sampleGet, samplePost],
      handlers: {
        "sample.create": async () => ({ id: "1" }),
      },
      forwardedNodeId: "remote-node",
      denyRemoteMutation: () => false,
      readBody: async () => ({ title: "hello" } as any),
      sendJson,
    });
    expect(handledForwarded).toBe(true);
    expect(replies[2]?.status).toBe(403);
    expect((replies[2]?.payload as any).error).toBe("operation_local_only");

    const handledErr = await dispatchOperationHttp({
      method: "POST",
      url: new URL("http://127.0.0.1:43110/v1/sample/lookup"),
      request: {} as any,
      response: {} as any,
      operations: [sampleGet, samplePost],
      handlers: {
        "sample.create": async () => {
          throw new OperationError(409, "already_exists", "duplicate");
        },
      },
      denyRemoteMutation: () => false,
      readBody: async () => ({ title: "hello" } as any),
      sendJson,
    });
    expect(handledErr).toBe(true);
    expect(replies[3]).toEqual({
      status: 409,
      payload: { error: "already_exists", message: "duplicate" },
    });
  });

  test("normalizes participant shorthands for operator, agent, session, and host", () => {
    expect(normalizeRoomParticipant("operator", 0)).toMatchObject({ kind: "operator", label: "operator" });
    expect(normalizeRoomParticipant("@reviewer", 1)).toMatchObject({ kind: "agent", label: "reviewer", spec: { agentId: "reviewer" } });
    expect(normalizeRoomParticipant("session:sess.abc", 2)).toMatchObject({ kind: "session", spec: { sessionId: "sess.abc" } });
    expect(normalizeRoomParticipant("host:peer-a:/repo/app:claude:opus", 3)).toMatchObject({
      kind: "host",
      label: "peer-a/claude",
      spec: { host: "peer-a", project: "/repo/app", harness: "claude", model: "opus" },
    });
  });
});
