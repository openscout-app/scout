import { required } from "../../shared/errors.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isRemoteA2AUrl,
  parseRemoteA2AUrl,
  runOutboundA2AAsk,
} from "./outbound.ts";
import { parseAskCommandOptions } from "../../../cli/options.ts";

describe("outbound A2A 1.0 client", () => {
  test("detects and validates remote HTTPS and loopback HTTP URLs fail-closed", () => {
    expect(isRemoteA2AUrl("https://a2a.openscout.app/@alice/reviewer")).toBe(true);
    expect(isRemoteA2AUrl("http://127.0.0.1:43110/a2a")).toBe(true);
    expect(isRemoteA2AUrl("http://example.com/a2a")).toBe(false);
    expect(isRemoteA2AUrl("@reviewer")).toBe(false);
    expect(() => parseRemoteA2AUrl("https://user:pass@a2a.openscout.app/@alice/reviewer")).toThrow(/embedded credentials/);
    expect(() => parseRemoteA2AUrl("https://example.com/task?token=secret")).toThrow(/credential-free/);
    expect(() => parseRemoteA2AUrl("http://example.com/@alice/reviewer")).toThrow(/must use https/);
  });

  test("inline timeout preserves the submitted handle without a second send", async () => {
    let now = 0;
    const events: string[] = [];
    const result = await runOutboundA2AAsk({
      targetUrl: "https://example.org/task", body: "hello", replyMode: "inline", timeoutSeconds: 1,
      now: () => now, sleep: async ms => { events.push("sleep"); now += ms; },
      onTask: receipt => { events.push(required(receipt.taskId, "receipt")); },
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const rpc = JSON.parse(String(init?.body));
        events.push(rpc.method);
        if (rpc.method === "SendMessage") expect(rpc.params.configuration.blocking).toBe(false);
        return Response.json({ result: { id: "task-1", status: { state: "TASK_STATE_SUBMITTED" } } });
      }) as typeof fetch,
    });
    expect(events).toEqual(["SendMessage", "task-1", "sleep", "GetTask", "sleep"]);
    expect(result).toMatchObject({ taskId: "task-1", state: "TASK_STATE_SUBMITTED", timedOut: true });
  });

  test("exchanges WAG assertion at /oauth/token, sends SendMessage, and polls GetTask in inline mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-a2a-outbound-"));
    try {
      const seen: Array<{ url: string; method: string; auth: string | null; body: string }> = [];
      let getCount = 0;

      const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        const body = String(init?.body ?? "");
        seen.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization"), body });

        if (url === "https://a2a.openscout.app/oauth/token") {
          expect(body).toContain("resource=https%3A%2F%2Fa2a.openscout.app%2F%40alice%2Freviewer");
          return Response.json({ access_token: "osa2a_secret_token_never_logged", token_type: "Bearer", expires_in: 900 });
        }

        const rpc = JSON.parse(body) as { id: string; method: string };
        expect(headers.get("authorization")).toBe("Bearer osa2a_secret_token_never_logged");
        if (rpc.method === "SendMessage") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              task: {
                id: "task-remote-1",
                contextId: "ctx-1",
                status: { state: "TASK_STATE_SUBMITTED" },
              },
            },
          });
        }
        if (rpc.method === "GetTask") {
          getCount += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              id: "task-remote-1",
              contextId: "ctx-1",
              status: {
                state: getCount >= 2 ? "TASK_STATE_COMPLETED" : "TASK_STATE_WORKING",
              },
              ...(getCount >= 2
                ? {
                    artifacts: [
                      {
                        artifactId: "art-1",
                        parts: [{ text: "Remote review complete: LGTM." }],
                      },
                    ],
                  }
                : {}),
            },
          });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const result = await runOutboundA2AAsk({
        targetUrl: "https://a2a.openscout.app/@alice/reviewer",
        body: "Please review PR #12",
        replyMode: "inline",
        timeoutSeconds: 10,
        pollIntervalMs: 1,
        issuerUrl: "https://id.openscout.app/m/m_0123456789abcdef01234567",
        workloadOptions: { supportDirectory: dir },
        fetchImpl,
        sleep: async () => {},
      });

      expect(result.ok).toBe(true);
      expect(result.taskId).toBe("task-remote-1");
      expect(result.state).toBe("TASK_STATE_COMPLETED");
      expect(result.outputText).toBe("Remote review complete: LGTM.");
      expect(result.timedOut).toBe(false);
      expect(JSON.stringify(result)).not.toContain("osa2a_secret_token_never_logged");
      expect(seen.map((s) => s.url)).toEqual([
        "https://a2a.openscout.app/oauth/token",
        "https://a2a.openscout.app/@alice/reviewer",
        "https://a2a.openscout.app/@alice/reviewer",
        "https://a2a.openscout.app/@alice/reviewer",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseAskCommandOptions parses positional and --to remote A2A URLs and rejects incompatible local flags", () => {
    const positional = parseAskCommandOptions(
      ["https://a2a.openscout.app/@alice/reviewer", "review", "PR #12", "--reply-mode", "inline"],
      process.cwd(),
    );
    expect(positional.targetLabel).toBe("https://a2a.openscout.app/@alice/reviewer");
    expect(positional.message).toBe("review PR #12");
    expect(positional.replyMode).toBe("inline");

    const explicitTo = parseAskCommandOptions(
      ["--to", "https://a2a.openscout.app/t/core/builder", "--a2a-token", "osa2a_abc", "run checks"],
      process.cwd(),
    );
    expect(explicitTo.targetLabel).toBe("https://a2a.openscout.app/t/core/builder");
    expect(explicitTo.a2aToken).toBe("osa2a_abc");
    expect(explicitTo.message).toBe("run checks");

    expect(() =>
      parseAskCommandOptions(["--to", "https://a2a.openscout.app/@alice/reviewer", "--operator", "hi"], process.cwd()),
    ).toThrow(/Remote A2A URL asks cannot be combined/);

    expect(() =>
      parseAskCommandOptions(["--to", "https://a2a.openscout.app/@alice/reviewer", "--harness", "codex", "hi"], process.cwd()),
    ).toThrow(/Remote A2A URL asks cannot be combined/);

    expect(() =>
      parseAskCommandOptions(["--to", "http://localhost:8123", "--harness", "codex", "hi"], process.cwd()),
    ).toThrow(/Remote A2A URL asks cannot be combined/);

    expect(() =>
      parseAskCommandOptions(["--to", " https://example.org", "--harness", "codex", "hi"], process.cwd()),
    ).toThrow(/Remote A2A URL asks cannot be combined/);

    expect(() =>
      parseAskCommandOptions(
        ["--to", "local-agent", "--to", "https://a2a.openscout.app/@alice/reviewer", "--harness", "codex", "hi"],
        process.cwd(),
      ),
    ).toThrow(/Remote A2A URL asks cannot be combined/);

    expect(() =>
      parseAskCommandOptions(
        [
          "--to", "https://a2a.openscout.app/@alice/reviewer",
          "--to", "https://other.example/@bob/reviewer",
          "--a2a-token", "osa2a_single_origin",
          "hi",
        ],
        process.cwd(),
      ),
    ).toThrow(/cannot be reused across multiple distinct remote A2A origins/);

    const localHarnessWithUrlBody = parseAskCommandOptions(
      ["--harness", "codex", "--", "https://example.org", "explain"],
      process.cwd(),
    );
    expect(localHarnessWithUrlBody.harness).toBe("codex");
    expect(localHarnessWithUrlBody.targetLabel).toBeUndefined();
    expect(localHarnessWithUrlBody.message).toBe("https://example.org explain");

    const operatorWithUrlBody = parseAskCommandOptions(
      ["--operator", "https://example.com check this link"],
      process.cwd(),
    );
    expect(operatorWithUrlBody.task?.operator).toBe(true);
    expect(operatorWithUrlBody.targetLabel).toBeUndefined();
    expect(operatorWithUrlBody.message).toBe("https://example.com check this link");
  });

  test("binds ambient OPENSCOUT_A2A_TOKEN and CF-Access headers to their configured origin", async () => {
    const seenHeaders: Array<{ url: string; auth: string | null; cfId: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        url: String(input),
        auth: headers.get("authorization"),
        cfId: headers.get("cf-access-client-id"),
      });
      return Response.json({
        jsonrpc: "2.0",
        id: "req-1",
        result: {
          task: {
            id: "t-origin",
            contextId: "ctx-1",
            status: { state: "TASK_STATE_COMPLETED", message: { role: "ROLE_AGENT", messageId: "m1", parts: [{ text: "ok" }] } },
          },
        },
      });
    }) as unknown as typeof fetch;

    const env: NodeJS.ProcessEnv = {
      OPENSCOUT_A2A_TOKEN: "osa2a_secret_should_not_leak",
      CF_ACCESS_CLIENT_ID: "cf-id-secret",
      CF_ACCESS_CLIENT_SECRET: "cf-secret",
    };

    // Third-party HTTPS origin must NOT receive ambient A2A token or CF-Access headers.
    await runOutboundA2AAsk({
      targetUrl: "https://untrusted.example.com/a2a",
      body: "hello",
      env,
      fetchImpl,
    });
    expect(seenHeaders[0]).toEqual({
      url: "https://untrusted.example.com/a2a",
      auth: null,
      cfId: null,
    });

    // Canonical a2a.openscout.app origin DOES receive origin-bound credentials.
    await runOutboundA2AAsk({
      targetUrl: "https://a2a.openscout.app/@alice/reviewer",
      body: "hello",
      env,
      fetchImpl,
    });
    expect(seenHeaders[1]).toEqual({
      url: "https://a2a.openscout.app/@alice/reviewer",
      auth: "Bearer osa2a_secret_should_not_leak",
      cfId: "cf-id-secret",
    });
  });

  test("preserves --context-root after -- as literal remote message body", () => {
    const parsed = parseAskCommandOptions(
      ["https://a2a.openscout.app/@alice/reviewer", "--", "--context-root", "/tmp/not-a-root", "--harness", "codex"],
      "/tmp/original-cwd",
    );
    expect(parsed.currentDirectory).toBe("/tmp/original-cwd");
    expect(parsed.targetLabel).toBe("https://a2a.openscout.app/@alice/reviewer");
    expect(parsed.message).toBe("--context-root /tmp/not-a-root --harness codex");
  });
});
