import { describe, expect, test } from "bun:test";
import {
  classifyPermissionWithJev,
  parseJevPermissionResponse,
} from "./jev-permission-classifier.js";

describe("jev-permission-classifier", () => {
  test("parses strict JSON buckets and downgrades low-confidence classifications fail-closed", () => {
    expect(parseJevPermissionResponse(
      '{"bucket":"routine","confidence":0.92,"reason":"read-only git show and grep"}',
      { model: "jev-latest", latencyMs: 140 },
    )).toEqual({
      provider: "jev",
      model: "jev-latest",
      bucket: "routine",
      confidence: 0.92,
      reason: "read-only git show and grep",
      latencyMs: 140,
    });

    // Low-confidence routine downgrades to reviewable (grace window), and very low downgrades to hold.
    expect(parseJevPermissionResponse(
      '{"bucket":"routine","confidence":0.70,"reason":"probably read-only"}',
      { model: "jev-latest", latencyMs: 90 },
    )?.bucket).toBe("reviewable");

    expect(parseJevPermissionResponse(
      '{"bucket":"reviewable","confidence":0.50,"reason":"unclear shell loop"}',
      { model: "jev-latest", latencyMs: 90 },
    )?.bucket).toBe("hold");

    expect(parseJevPermissionResponse("not json", { model: "jev-latest", latencyMs: 10 })).toBeNull();
    expect(parseJevPermissionResponse('{"bucket":"allow","confidence":1}', { model: "jev-latest", latencyMs: 10 })).toBeNull();
  });

  test("returns null immediately when TYPESAFE_API_KEY is unset", async () => {
    let called = false;
    const result = await classifyPermissionWithJev(
      {
        harness: "claude",
        toolName: "Bash",
        command: "for f in a b; do git show HEAD:$f; done",
        summary: "Run a command",
        projectRoot: "/repo",
        risk: "unknown",
        firstSeen: true,
      },
      {
        apiKey: "",
        fetchImpl: (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch,
      },
    );
    expect(result).toBeNull();
    expect(called).toBe(false);
  });

  test("calls TypeSafe Jev endpoint and returns calibrated classification", async () => {
    let seenAuth = "";
    const result = await classifyPermissionWithJev(
      {
        harness: "claude",
        toolName: "Bash",
        command: "for f in a.ts b.ts; do git show HEAD:$f > /tmp/$(basename $f); done",
        summary: "Inspect files from commit",
        projectRoot: "/repo",
        risk: "unknown",
        firstSeen: true,
      },
      {
        apiKey: "ts-test-key",
        baseUrl: "https://jev.example/v1",
        fetchImpl: (async (_url, init) => {
          seenAuth = (init?.headers as Record<string, string>)?.authorization ?? "";
          return Response.json({
            model: "jev-latest",
            choices: [{ message: { content: '{"bucket":"reviewable","confidence":0.84,"reason":"writes commit copies to /tmp scratchpad"}' } }],
          });
        }) as unknown as typeof fetch,
      },
    );
    expect(seenAuth).toBe("Bearer ts-test-key");
    expect(result).toMatchObject({
      provider: "jev",
      model: "jev-latest",
      bucket: "reviewable",
      confidence: 0.84,
      reason: "writes commit copies to /tmp scratchpad",
    });
  });

  test("fails closed to null on HTTP error or network throw", async () => {
    const errored = await classifyPermissionWithJev(
      { harness: "claude", toolName: "Bash", command: "x", summary: "x", projectRoot: "/repo", risk: "unknown", firstSeen: true },
      { apiKey: "k", fetchImpl: (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch },
    );
    expect(errored).toBeNull();

    const threw = await classifyPermissionWithJev(
      { harness: "claude", toolName: "Bash", command: "x", summary: "x", projectRoot: "/repo", risk: "unknown", firstSeen: true },
      { apiKey: "k", fetchImpl: (async () => { throw new Error("timeout"); }) as unknown as typeof fetch },
    );
    expect(threw).toBeNull();
  });
});
