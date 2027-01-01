import { expect, test } from "bun:test";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";
import type { CloudEnvironment } from "@openscout/runtime/hub";

import type { askScoutQuestion, ScoutAskResult } from "../broker/service.ts";
import { createMobileCloudStatusReader, startMobileCloudSession } from "./cloud-session.ts";

const claude: CloudEnvironment = {
  provider: "managed-agents", label: "Claude Managed Agents", harness: "claude",
  available: true, defaultModel: "claude-opus-5-5", defaultEnvironmentId: null,
};
const codex: CloudEnvironment = {
  provider: "codex-cloud", label: "Codex Cloud", harness: "codex",
  available: false, defaultModel: null, defaultEnvironmentId: "env_saved",
};

test("status lists both places, and models only for the ones that can start", async () => {
  const status = await createMobileCloudStatusReader({
    readEnvironments: async () => [claude, codex], readRuntimeCatalog: async () => null,
  })();
  expect(status.environments).toEqual([claude, codex]);
  expect(status.catalog).toMatchObject({ schemaVersion: "openscout.runtime-capabilities.v1", scope: "global", efforts: [] });
  expect(status.catalog.harnesses.map((harness) => harness.id)).toEqual(["claude"]);
  expect(status.catalog.models.length).toBeGreaterThan(0);
  expect(status.catalog.models.every((model) => model.harnesses.join() === "claude")).toBe(true);
  expect(status.catalog.models.find((model) => model.isDefault)?.id).toBe("claude-opus-5-5");
});

test("phones that ask together share one check, and a failed check is not kept", async () => {
  let now = 0;
  let checks = 0;
  const read = createMobileCloudStatusReader({
    now: () => now,
    readRuntimeCatalog: async () => null,
    readEnvironments: async () => {
      checks += 1;
      if (checks === 1) throw new Error("the check failed");
      return [claude, codex];
    },
  });
  await expect(read()).rejects.toThrow("the check failed");
  await Promise.all([read(), read()]);
  await read();
  expect(checks).toBe(2);
  now = 15_000;
  await read();
  expect(checks).toBe(3);
});

type Ask = Parameters<typeof askScoutQuestion>[0];
function asks(answer: Partial<ScoutAskResult> | Error) {
  const sent: Ask[] = [];
  const ask = async (input: Ask): Promise<ScoutAskResult> => {
    sent.push(input);
    if (answer instanceof Error) throw answer;
    return { usedBroker: true, ...answer };
  };
  return { sent, ask, readEnvironments: async () => [claude, codex] };
}
const request = { harness: "claude", prompt: "  Fix the build  ", idempotencyKey: "start-1" };
const refusedBy = (status: number, body: Record<string, unknown>) =>
  new ScoutBrokerHttpError(status, "/v1/deliver", JSON.stringify(body), String(body.error));

test("a start asks the runtime for a new cloud session and returns the conversation to open", async () => {
  const host = asks({
    conversationId: "chn-1", messageId: "msg-1", targetAgentId: "cloud-1", targetSessionId: "cloud-1",
    flight: { id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "cloud-1", state: "queued" },
  });
  expect(await startMobileCloudSession({ ...request, model: "claude-sonnet-5-6" }, { ...host, deviceId: "ipad" })).toEqual({
    ok: true, conversationId: "chn-1", messageId: "msg-1", flightId: "flt-1", agentId: "cloud-1", sessionId: "cloud-1",
  });
  expect(host.sent).toEqual([expect.objectContaining({
    senderId: "operator",
    target: { kind: "project_path", projectPath: "cloud", host: "cloud" },
    body: "Fix the build",
    executionHarness: "claude",
    executionModel: "claude-sonnet-5-6",
    executionSession: "new",
    clientMessageId: "start-1",
    source: "scout-mobile",
    messageMetadata: { deviceId: "ipad" },
  })]);
});

test("a Codex start carries its environment, and blank choices mean the host's defaults", async () => {
  const host = asks({ conversationId: "chn-1" });
  await startMobileCloudSession({ ...request, harness: "codex", environmentId: "env_abc", model: " " }, host);
  await startMobileCloudSession({ ...request, harness: "codex", environmentId: " ", model: null }, host);
  expect(host.sent.map((ask) => ask.target)).toEqual([
    { kind: "project_path", projectPath: "cloud", host: "cloud", environment: "env_abc" },
    { kind: "project_path", projectPath: "cloud", host: "cloud" },
  ]);
  expect(host.sent.some((ask) => "executionModel" in ask)).toBe(false);
});

test("nothing is asked without a prompt or a usable key", async () => {
  const host = asks({ conversationId: "chn-1" });
  expect(await startMobileCloudSession({ ...request, prompt: " \n" }, host))
    .toEqual({ ok: false, code: "empty_prompt", message: "Enter a prompt to start a cloud session." });
  expect(await startMobileCloudSession({ ...request, idempotencyKey: "" }, host)).toMatchObject({ code: "invalid_idempotency_key" });
  expect(await startMobileCloudSession({ ...request, idempotencyKey: "has a space" }, host)).toMatchObject({ code: "invalid_idempotency_key" });
  expect(host.sent).toEqual([]);
});

test("a refusal says what happened, and never calls an unknown outcome a failure", async () => {
  const outcome = async (answer: Parameters<typeof asks>[0], harness = "claude") => {
    const result = await startMobileCloudSession({ ...request, harness }, asks(answer));
    return result.ok ? "started" : result.code;
  };
  expect(await outcome({ usedBroker: false })).toBe("runtime_unavailable");
  expect(await outcome({ conversationId: undefined })).toBe("start_refused");
  expect(await outcome(refusedBy(400, { error: "bad_request", detail: "request id already assigned to different content" }))).toBe("idempotency_key_conflict");
  expect(await outcome(refusedBy(400, { error: "bad_request", detail: "request_outcome_unknown: reconcile this request" }))).toBe("outcome_unknown");
  expect(await outcome(refusedBy(500, { error: "internal" }))).toBe("outcome_unknown");
  expect(await outcome(new Error("The operation timed out."))).toBe("outcome_unknown");
  expect(await outcome(refusedBy(503, { error: "broker_busy", detail: "Too much work" }))).toBe("start_refused");
  // Codex signed out after the phone listed it: the runtime's answer is a CLI hint.
  expect(await outcome(refusedBy(400, { error: "bad_request", detail: "--on cloud --harness codex requires Codex CLI" }), "codex")).toBe("not_available");
  expect(await startMobileCloudSession(request, asks(refusedBy(400, { error: "bad_request", detail: "That model is not offered." }))))
    .toEqual({ ok: false, code: "start_refused", message: "That model is not offered." });
});
