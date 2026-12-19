import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyPermissionWithJev,
  parseJevPermissionResponse,
} from "./jev-permission-classifier.js";

// The classifier reads saved provider keys from the Scout home. Give these tests
// an empty one, so they never load this host's own keys.
const originalHome = process.env.OPENSCOUT_HOME;
const emptyHome = mkdtempSync(join(tmpdir(), "scout-classifier-home-"));
beforeAll(() => { process.env.OPENSCOUT_HOME = emptyHome; });
afterAll(() => {
  if (originalHome === undefined) delete process.env.OPENSCOUT_HOME;
  else process.env.OPENSCOUT_HOME = originalHome;
  rmSync(emptyHome, { recursive: true, force: true });
});

describe("jev-permission-classifier", () => {
  test("parses strict JSON buckets and downgrades low-confidence classifications fail-closed", () => {
    expect(parseJevPermissionResponse(
      '{"bucket":"routine","confidence":0.92,"reason":"read-only git status"}',
      { model: "jev-latest", latencyMs: 140 },
    )).toEqual({
      provider: "jev",
      model: "jev-latest",
      bucket: "routine",
      verdict: "routine",
      confidence: 0.92,
      reason: "read-only git status",
      latencyMs: 140,
    });

    // Low-confidence routine downgrades to reviewable; <0.65 downgrades to hold.
    expect(parseJevPermissionResponse(
      '{"bucket":"routine","confidence":0.70,"reason":"probably safe"}',
      { model: "jev-latest", latencyMs: 90 },
    )?.bucket).toBe("reviewable");

    expect(parseJevPermissionResponse(
      '{"bucket":"reviewable","confidence":0.50,"reason":"uncertain script"}',
      { model: "jev-latest", latencyMs: 90 },
    )?.bucket).toBe("hold");

    expect(parseJevPermissionResponse("not json", { model: "jev-latest", latencyMs: 10 })).toBeNull();
    expect(parseJevPermissionResponse('{"bucket":"allow","confidence":1}', { model: "jev-latest", latencyMs: 10 })).toBeNull();
  });

  test("returns null immediately when TYPESAFE_API_KEY is unset", async () => {
    const original = process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
    let called = false;
    try {
      const result = await classifyPermissionWithJev({
        harness: "claude",
        toolName: "Bash",
        command: "git status",
        summary: "Run git status",
        projectRoot: "/work/app",
        risk: "workspace",
        firstSeen: true,
      }, {
        fetchImpl: (async () => { called = true; return new Response("ok"); }) as unknown as typeof fetch,
      });
      expect(result).toBeNull();
      expect(called).toBe(false);
    } finally {
      if (original !== undefined) process.env.TYPESAFE_API_KEY = original;
    }
  });

  test("calls TypeSafe Jev /v1/systemone endpoint and returns calibrated classification", async () => {
    let seenUrl = "";
    const result = await classifyPermissionWithJev({
      harness: "claude",
      toolName: "Bash",
      command: "for f in a b; do git show HEAD:$f; done",
      summary: "Inspect files from HEAD",
      projectRoot: "/work/app",
      risk: "unknown",
      firstSeen: true,
    }, {
      apiKey: "tsf_test_key_1234",
      baseUrl: "https://jev.example/v1",
      now: () => 1000,
      fetchImpl: (async (url) => {
        seenUrl = String(url);
        return Response.json({
          model: "jev-latest",
          answers: {
            bucket: { type: "choice", choice: "reviewable", probabilities: { reviewable: 0.86 } },
            needs_operator_judgment: { type: "noul", noul: 0.15 },
          },
        });
      }) as typeof fetch,
    });
    expect(seenUrl).toBe("https://jev.example/v1/systemone");
    expect(result).toEqual({
      provider: "jev",
      model: "jev-latest",
      bucket: "reviewable",
      verdict: "reviewable",
      confidence: 0.86,
      reason: "Novel step — brief review window",
      latencyMs: 0,
    });
  });

  test("fails closed to null on HTTP error or network throw", async () => {
    const input = {
      harness: "claude",
      toolName: "Bash",
      command: "echo hi",
      summary: "Echo",
      projectRoot: "/work/app",
      risk: "workspace",
      firstSeen: true,
    };
    const httpErr = await classifyPermissionWithJev(input, {
      apiKey: "tsf_test_key_1234",
      fetchImpl: (async () => new Response("rate limited", { status: 429 })) as typeof fetch,
    });
    expect(httpErr).toBeNull();

    const netErr = await classifyPermissionWithJev(input, {
      apiKey: "tsf_test_key_1234",
      fetchImpl: (async () => { throw new Error("timeout"); }) as typeof fetch,
    });
    expect(netErr).toBeNull();
  });
});
