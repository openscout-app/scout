import { required } from "../../shared/errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  requestScoutBrokerJson,
  ScoutBrokerHttpError,
  setBrokerRequestEnvResolver,
  setUnsignedOperatorClaimPolicy,
} from "@openscout/runtime/client";
import { ScoutCliError } from "../../shared/errors.ts";
import { createBrokerJsonRequest, isConfirmedBrokerAbsentError, requestBrokerJson } from "./request.ts";
import { directoryAgentSenderId, isOperatorSenderId } from "./sender.ts";
import { ackInboxItem, claimInboxItem, nackInboxItem } from "../../../mcp/transport/scout-channel.ts";

type RecordedRequest = {
  method: string;
  url: string;
  rawBody: string;
  parsedBody: unknown;
};

async function startUnixSocketBroker(
  handler: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<{ socketPath: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "scout-broker-req-"));
  const socketPath = join(dir, "broker.sock");
  const requests: RecordedRequest[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let parsedBody: unknown = undefined;
      if (rawBody.length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        rawBody,
        parsedBody,
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await required(cleanups.pop(), "cleanups")();
  }
});

describe("unified broker JSON request client", () => {
  test("routes GET/POST/PATCH/DELETE over a Unix-socket-only broker without double-encoding stringified bodies", async () => {
    const fake = await startUnixSocketBroker((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, echoed: req.parsedBody ?? null }));
    });
    cleanups.push(fake.close);

    // Deliberately point the HTTP baseUrl at a closed port + set SOCKET_ONLY=1 so TCP cannot succeed.
    const env: NodeJS.ProcessEnv = {
      OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
      OPENSCOUT_BROKER_SOCKET_PATH: fake.socketPath,
      OPENSCOUT_BROKER_SOCKET_ONLY: "1",
    };
    const brokerRequest = createBrokerJsonRequest({
      resolveBrokerUrl: () => "http://127.0.0.1:1",
      env,
    });

    const getRes = await brokerRequest<{ ok: boolean; method: string }>("/v1/aliases?scope=all");
    expect(getRes).toMatchObject({ ok: true, method: "GET" });

    const postRes = await brokerRequest<{ ok: boolean; echoed: unknown }>("/v1/aliases", {
      method: "POST",
      body: JSON.stringify({ alias: "ops", target: { kind: "agent", id: "ops-1" } }),
    });
    expect(postRes.echoed).toEqual({ alias: "ops", target: { kind: "agent", id: "ops-1" } });
    // Must be JSON object on the wire, never a double-encoded JSON string.
    expect(typeof fake.requests[1].parsedBody).toBe("object");

    const patchRes = await brokerRequest<{ ok: boolean; method: string; echoed: unknown }>("/v1/aliases/ops", {
      method: "PATCH",
      body: JSON.stringify({ disabled: true }),
    });
    expect(patchRes).toMatchObject({ ok: true, method: "PATCH", echoed: { disabled: true } });

    const delRes = await brokerRequest<{ ok: boolean; method: string }>("/v1/aliases/ops", {
      method: "DELETE",
    });
    expect(delRes).toMatchObject({ ok: true, method: "DELETE" });
  });

  test("preserves detail ?? error and error-with-detail error messages and CLI error classes", async () => {
    const fake = await startUnixSocketBroker((req, res) => {
      res.statusCode = req.url === "/v1/conflict" ? 409 : 422;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "invalid_alias", detail: "alias name is reserved" }));
    });
    cleanups.push(fake.close);

    const env: NodeJS.ProcessEnv = {
      OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
      OPENSCOUT_BROKER_SOCKET_PATH: fake.socketPath,
      OPENSCOUT_BROKER_SOCKET_ONLY: "1",
    };

    await expect(
      requestBrokerJson("http://127.0.0.1:1", "/v1/conflict", { method: "POST", body: "{}" }, { env }),
    ).rejects.toThrow("alias name is reserved");

    let cliError: unknown;
    try {
      await requestBrokerJson(
        "http://127.0.0.1:1",
        "/v1/desk",
        { method: "POST", body: "{}" },
        { env, errorClass: "cli", errorFormat: "error-with-detail", fallbackPrefix: "desk request failed" },
      );
    } catch (error) {
      cliError = error;
    }
    expect(cliError).toBeInstanceOf(ScoutCliError);
    expect((cliError as Error).message).toBe("invalid_alias: alias name is reserved");
  });

  test("enforces OPENSCOUT_BROKER_SOCKET_ONLY=1 when no socket path is available", async () => {
    await expect(
      requestBrokerJson(
        "http://127.0.0.1:1",
        "/v1/aliases",
        undefined,
        { env: { OPENSCOUT_BROKER_SOCKET_ONLY: "1" }, socketPath: null },
      ),
    ).rejects.toThrow(/socket-only/i);
  });

  test("scout-channel claim/ack/nack use Unix-socket transport and surface non-404/409 errors", async () => {
    const fake = await startUnixSocketBroker((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/inbox/claim") {
        const body = req.parsedBody as { itemId?: string };
        if (body.itemId === "already-claimed") {
          res.statusCode = 409;
          res.end(JSON.stringify({ error: "already_claimed" }));
          return;
        }
        if (body.itemId === "server-boom") {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: "db_locked" }));
          return;
        }
        res.end(JSON.stringify({ claimed: { id: body.itemId, leaseGeneration: 2 } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    cleanups.push(fake.close);

    const env: NodeJS.ProcessEnv = {
      OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
      OPENSCOUT_BROKER_SOCKET_PATH: fake.socketPath,
      OPENSCOUT_BROKER_SOCKET_ONLY: "1",
    };

    const claimed = await claimInboxItem({ baseUrl: "http://127.0.0.1:1" }, { itemId: "item-1", targetId: "agent-a" }, env);
    expect(claimed?.id).toBe("item-1");

    // 409 returns null cleanly (another consumer claimed the lease).
    const conflict = await claimInboxItem({ baseUrl: "http://127.0.0.1:1" }, { itemId: "already-claimed", targetId: "agent-a" }, env);
    expect(conflict).toBeNull();

    // 500 surfaces instead of silently collapsing to null.
    await expect(
      claimInboxItem({ baseUrl: "http://127.0.0.1:1" }, { itemId: "server-boom", targetId: "agent-a" }, env),
    ).rejects.toThrow(/500/);

    await ackInboxItem({ baseUrl: "http://127.0.0.1:1" }, { itemId: "item-1", leaseOwner: "scout-channel:agent-a", leaseGeneration: 2 }, env);
    await nackInboxItem({ baseUrl: "http://127.0.0.1:1" }, { itemId: "item-1", leaseOwner: "scout-channel:agent-a", leaseGeneration: 2, reason: "retry" }, env);
    expect(fake.requests.map((r) => r.url)).toEqual([
      "/v1/inbox/claim",
      "/v1/inbox/claim",
      "/v1/inbox/claim",
      "/v1/inbox/ack",
      "/v1/inbox/nack",
    ]);
  });

  test("isConfirmedBrokerAbsentError accepts only pre-delivery absence and rejects ambiguous/policy/TLS failures", async () => {
    expect(isConfirmedBrokerAbsentError(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isConfirmedBrokerAbsentError(Object.assign(new Error("missing sock"), { code: "ENOENT" }))).toBe(true);
    expect(isConfirmedBrokerAbsentError(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBe(true);
    expect(isConfirmedBrokerAbsentError(new Error("Scout broker socket does not exist: /tmp/x.sock"))).toBe(true);

    // Ambiguous mid-flight errors, timeouts, aborts, and TLS cert errors must NOT trigger offline fallback.
    expect(isConfirmedBrokerAbsentError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(false);
    expect(isConfirmedBrokerAbsentError(Object.assign(new Error("broken pipe"), { code: "EPIPE" }))).toBe(false);
    expect(isConfirmedBrokerAbsentError(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe(false);
    expect(isConfirmedBrokerAbsentError(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(false);
    expect(isConfirmedBrokerAbsentError(new TypeError("fetch failed", { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } }))).toBe(false);
    expect(isConfirmedBrokerAbsentError(new TypeError("fetch failed"))).toBe(false);

    // HTTP errors, CLI errors, and transport-policy refusals must NOT trigger offline fallback.
    expect(isConfirmedBrokerAbsentError(new ScoutCliError("bad request"))).toBe(false);
    expect(isConfirmedBrokerAbsentError(new ScoutBrokerHttpError(403, "/v1/roles/x/materialize", "denied"))).toBe(false);
    expect(isConfirmedBrokerAbsentError(new Error("Scout broker socket-only request has no socket path"))).toBe(false);
    expect(isConfirmedBrokerAbsentError(new Error("Remote Scout broker requires HTTPS"))).toBe(false);
    expect(isConfirmedBrokerAbsentError(new Error("Operator attribution is unavailable: broker identity could not be verified"))).toBe(false);

    // Verify actual socket-only error from requestBrokerJson is NOT classified as broker absence.
    let socketPolicyError: unknown;
    try {
      await requestBrokerJson("http://127.0.0.1:1", "/v1/aliases", undefined, {
        env: { OPENSCOUT_BROKER_SOCKET_ONLY: "1" },
        socketPath: null,
      });
    } catch (error) {
      socketPolicyError = error;
    }
    expect(isConfirmedBrokerAbsentError(socketPolicyError)).toBe(false);
  });

  test("setBrokerRequestEnvResolver isolates callers omitting options.env from process.env attribution keys and enables per-call claim rewrites", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-attr-iso-"));
    const keyFile = join(dir, "launcher.key");
    writeFileSync(keyFile, "a1".repeat(32), { mode: 0o600 });
    const prevKey = process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE;

    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const seenBodies: unknown[] = [];
    const fake = await startUnixSocketBroker((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/node") {
        res.end(JSON.stringify({ card: { keyId: "b".repeat(64) } }));
        return;
      }
      seenBodies.push(req.parsedBody);
      res.end(JSON.stringify({ ok: true }));
    });
    // Capture request headers via a tiny wrapper server on TCP loopback (non-prod port).
    const headerServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/v1/node") {
          return Response.json({ card: { keyId: "b".repeat(64) } });
        }
        seenHeaders.push({ "x-openscout-local-admin": request.headers.get("x-openscout-local-admin") ?? undefined });
        seenBodies.push(await request.json());
        return Response.json({ ok: true });
      },
    });
    cleanups.push(fake.close);
    cleanups.push(async () => {
      headerServer.stop(true);
      setBrokerRequestEnvResolver(null);
      setUnsignedOperatorClaimPolicy(undefined);
      if (prevKey === undefined) delete process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE;
      else process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE = prevKey;
      rmSync(dir, { recursive: true, force: true });
    });

    process.env.OPENSCOUT_ATTRIBUTION_KEY_FILE = keyFile;
    let activeDir = "/work/session-alpha";
    let activeEnv: NodeJS.ProcessEnv = {};
    setBrokerRequestEnvResolver(() => activeEnv);
    setUnsignedOperatorClaimPolicy({
      isOperatorClaim: isOperatorSenderId,
      replacement: () => directoryAgentSenderId(activeDir, activeEnv),
    });

    const baseUrl = `http://127.0.0.1:${headerServer.port}`;
    // Caller omits options.env (like show-visibility.ts or ask-wait-tools.ts): must NOT pick up process.env key,
    // and runtime withOperatorClaimFor must rewrite raw "operator" to the active session's workspace agent.
    await requestScoutBrokerJson(baseUrl, "/v1/shows", {
      method: "POST",
      body: { caller: { actorId: "operator" } },
    });
    activeDir = "/work/session-beta";
    await requestScoutBrokerJson(baseUrl, "/v1/shows", {
      method: "POST",
      body: { caller: { actorId: "operator" } },
    });

    expect(seenHeaders).toEqual([
      { "x-openscout-local-admin": undefined },
      { "x-openscout-local-admin": undefined },
    ]);
    expect(seenBodies).toEqual([
      { caller: { actorId: directoryAgentSenderId("/work/session-alpha", {}) } },
      { caller: { actorId: directoryAgentSenderId("/work/session-beta", {}) } },
    ]);
  });
});
