import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import {
  a2aAgentCardFromScoutCard,
  a2aTaskFromFlight,
  a2aTextFromMessage,
  buildScopedA2AUrl,
  projectA2APart,
  type A2AAgentCard,
  type A2APart,
  type A2AStrictAgentCard,
  type A2ATask,
  type FlightRecord,
  type InvocationRequest,
  type ScoutAgentCard,
} from "./index";

// Local consumer for the subset exercised here, not a full protobuf validator.
// a2aproject/A2A@36bf3f4f95186af959b7af350ae262d1b58ceb0c specification/a2a.proto
function onlyFields(value: object, fields: string) {
  const allowed = fields.split(" ");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unknown field: ${key}`);
  }
}

function readCard(card: A2AAgentCard | A2AStrictAgentCard) {
  onlyFields(card, "name description provider version documentationUrl capabilities defaultInputModes defaultOutputModes skills supportedInterfaces securitySchemes securityRequirements");
  if (card.provider) onlyFields(card.provider, "url organization");
  onlyFields(card.capabilities, "streaming pushNotifications extendedAgentCard extensions");
  for (const extension of card.capabilities.extensions ?? []) onlyFields(extension, "uri description required params");
  for (const entry of card.supportedInterfaces ?? []) onlyFields(entry, "url protocolBinding protocolVersion tenant");
  for (const skill of card.skills) {
    onlyFields(skill, "id name description tags examples inputModes outputModes securityRequirements");
  }
  for (const scheme of Object.values(card.securitySchemes ?? {}) as Array<Record<string, object>>) {
    onlyFields(scheme, "httpAuthSecurityScheme apiKeySecurityScheme");
    if (Object.keys(scheme).length !== 1) throw new Error("Expected one security scheme");
    if (scheme.httpAuthSecurityScheme) onlyFields(scheme.httpAuthSecurityScheme, "description scheme bearerFormat");
    if (scheme.apiKeySecurityScheme) onlyFields(scheme.apiKeySecurityScheme, "description location name");
  }
  if ("securityRequirements" in card) {
    for (const requirement of card.securityRequirements ?? []) {
      onlyFields(requirement, "schemes");
      for (const list of Object.values(requirement.schemes)) onlyFields(list, "list");
    }
  }
}

function readPart(part: A2APart) {
  onlyFields(part, "text data url raw mediaType filename metadata");
  const arms = ["text", "data", "url", "raw"].filter(key => key in part);
  if (arms.length !== 1) throw new Error("Expected one content field");
  return arms[0];
}

function readTask(task: A2ATask) {
  onlyFields(task, "id contextId status artifacts history metadata");
  onlyFields(task.status, "state message timestamp");
  for (const message of [task.status.message, ...(task.history ?? [])]) {
    if (!message) continue;
    onlyFields(message, "messageId contextId taskId role parts metadata extensions");
    message.parts.forEach(readPart);
  }
  return task.artifacts?.flatMap(artifact => {
    onlyFields(artifact, "artifactId name description parts metadata");
    return artifact.parts.map(readPart);
  });
}

describe("A2A protocol mapping", () => {
  test("round-trips text, links, bytes and data without exposing local flight metadata", () => {
    const invocation: InvocationRequest = {
      origin: { source: "unknown" },
      id: "inv-a2a-1",
      requesterId: "operator",
      requesterNodeId: "node.local",
      targetAgentId: "agent.local",
      action: "consult",
      task: "Summarize this.",
      conversationId: "ctx-a2a",
      ensureAwake: true,
      stream: false,
      createdAt: 1,
    };
    const flight: FlightRecord = {
      id: "flt-a2a-1",
      invocationId: invocation.id,
      requesterId: invocation.requesterId,
      targetAgentId: invocation.targetAgentId,
      state: "completed",
      output: "Done.",
      startedAt: 2,
      completedAt: 3,
    };

    const task = a2aTaskFromFlight(flight, invocation, { includeHistory: true });

    expect(task).toMatchObject({
      id: "flt-a2a-1",
      contextId: "ctx-a2a",
      status: {
        state: "TASK_STATE_COMPLETED",
      },
      artifacts: [
        {
          artifactId: "flt-a2a-1:output",
          parts: [{ text: "Done." }],
        },
      ],
    });
    expect(task.history?.map((message) => message.role)).toEqual(["ROLE_USER", "ROLE_AGENT"]);
    expect(a2aTextFromMessage(task.history?.[1])).toBe("Done.");

    const evidence = [
      { file: { uri: "https://example.invalid/check.log", mimeType: "text/plain", name: "check.log" } },
      { file: { bytes: "YWJj", mimeType: "text/plain" } },
      { data: { passed: 1 }, metadata: { mimeType: "application/a2ui+json" } },
    ] as const;
    const scoped = {
      ...flight, summary: "One check passed.",
      metadata: { a2aWorkloadId: "wl_review", sessionTrace: ["private"], endpointId: "private", a2aApprovalId: "private" },
    };
    const strict = a2aTaskFromFlight(scoped, invocation, {
      protocolVersion: "1.0", parts: evidence, includeHistory: true,
    });
    expect(readTask(JSON.parse(JSON.stringify(strict)))).toEqual(["text", "url", "raw", "data"]);
    expect(strict.artifacts?.[0]?.parts).toEqual([
      { text: "Done." },
      { url: "https://example.invalid/check.log", mediaType: "text/plain", filename: "check.log" },
      { raw: "YWJj", mediaType: "text/plain" },
      evidence[2],
    ]);
    expect(strict.metadata).toEqual({ scoutInvocationId: flight.invocationId, scoutWorkloadId: "wl_review" });
    expect(a2aTaskFromFlight({
      ...flight, metadata: { a2aWorkloadId: "/private/path", scoutInvocationId: "spoofed" },
    }, invocation, { stripLocalHints: true }).metadata).toEqual({ scoutInvocationId: flight.invocationId });
    expect(strict.id).toBe(task.id);
    expect(strict.contextId).toBe(task.contextId);

    const legacy = a2aTaskFromFlight(scoped, invocation, {
      protocolVersion: "0.3", parts: required(strict.artifacts)[0].parts.slice(1), stripLocalHints: true, includeHistory: true,
    });
    expect(legacy.metadata).toEqual(strict.metadata);
    expect(legacy.artifacts?.[0]?.parts).toEqual([
      { kind: "text", text: "Done." },
      { kind: "file", ...evidence[0] },
      { kind: "file", ...evidence[1] },
      { kind: "data", ...evidence[2] },
    ]);
    expect(legacy.status.message?.parts).toEqual([{ kind: "text", text: scoped.summary }]);
    expect(legacy.history?.[0]?.parts).toEqual([{ kind: "text", text: invocation.task }]);
    expect(() => readTask(legacy)).toThrow("kind");
    expect(() => readPart(evidence[0])).toThrow("file");
  });

  test("keeps a readable answer first even for an evidence-only flight", () => {
    const flight: FlightRecord = {
      id: "flight", invocationId: "inv", requesterId: "me", targetAgentId: "agent", state: "completed",
    };
    const raw = { raw: "YQ==" };
    const project = (parts: A2APart[], summary?: string) =>
      a2aTaskFromFlight({ ...flight, summary }, undefined, { wireFormat: "strict", parts }).artifacts?.[0]?.parts;
    expect(() => project([raw], "  ")).toThrow("readable text");
    expect(project([raw], "Summary")).toEqual([{ text: "Summary" }, raw]);
    expect(project([raw, { text: "Report" }])).toEqual([{ text: "Report" }, raw]);
  });

  test("rejects ambiguous parts and unsafe evidence in either wire format", () => {
    const invalid: unknown[] = [
      {}, { file: {} }, { file: { uri: "https://example.invalid", bytes: "YQ==" } },
      { text: "ignored", url: "https://example.invalid" }, { kind: "file", text: "ambiguous" },
      { raw: "" }, { raw: "A===" }, { file: { bytes: "not base64" } },
      { raw: "YQ==", filename: "../private" },
    ];
    for (const url of [
      "file:///local/path", "/abs/path", "../private", "data:text/plain,x", "javascript:void(0)",
      "http://10.0.0.5/log", "https://user:pass@example.invalid/log", "https://example.invalid/osa2a_0123456789abcdef",
      "https://example.invalid/?id=ai_0123456789abcdefghijklmn", "https://example.invalid/%6fsbr_0123456789abcdef",
      "https://example.invalid/%256fsbr_secret",
      "https://example.invalid/?id=eyJhbGciOiJub25lIn0.e30.signature",
    ]) invalid.push({ url }, { file: { uri: url } });
    for (const wireFormat of ["strict", "legacy"] as const) {
      for (const part of invalid) expect(() => projectA2APart(part as A2APart, { wireFormat })).toThrow();
    }
    const url = "http://[::1]:8080/openai_review/check";
    expect(projectA2APart({ file: { uri: url } }, { strict: true })).toEqual({ url });
  });

  test("keeps compatibility for existing callers and selects an explicit strict or legacy card", () => {
    const card: ScoutAgentCard = {
      id: "agent.local",
      agentId: "agent.local",
      definitionId: "agent",
      displayName: "Agent Local",
      description: "A local test agent.",
      provider: { organization: "OpenScout" },
      skills: [{ id: "review", name: "Review", description: "Review code." }],
      handle: "agent",
      projectRoot: "/tmp/agent",
      currentDirectory: "/tmp/agent",
      harness: "http",
      transport: "http",
      createdAt: 1,
      brokerRegistered: true,
      returnAddress: {
        actorId: "agent.local",
        handle: "agent",
      },
    };

    const a2aCard = a2aAgentCardFromScoutCard(card, {
      url: "http://127.0.0.1:38001/v1/a2a/agents/agent.local/rpc",
    });

    expect(a2aCard.protocolVersion).toBe("1.0");
    expect(a2aCard.supportedInterfaces?.[0]).toMatchObject({
      protocolBinding: "JSONRPC",
      tenant: "agent.local",
    });
    expect(a2aCard.skills[0]?.id).toBe("review");
    expect(() => readCard(a2aCard)).toThrow("Unknown field");

    const url = "https://example.invalid/t/acme/review";
    const scoped: ScoutAgentCard = {
      ...card, selector: "@private", sessionId: "private", metadata: { private: true },
      documentationUrl: "file:///private/docs", provider: { organization: "Scout", url: "file:///private/provider" },
      supportedInterfaces: [{ protocol: "a2a", url: "https://private.invalid" }],
      exposure: {
        workloadId: "wl_01jfd9k2m7n8q3r4s5t6v7w8x9", scope: "team", teamId: "acme", slug: "review",
        posture: "approve-on-effect", cardVisibility: "members", offlineQueue: "reject",
      },
    };
    const strict = a2aAgentCardFromScoutCard(scoped, { url, wireFormat: "strict" });
    readCard(JSON.parse(JSON.stringify(strict)));
    expect(strict).toEqual(a2aAgentCardFromScoutCard(scoped, { url, protocolVersion: "1.0" }));
    expect(strict.supportedInterfaces).toEqual([{
      url, tenant: required(scoped.exposure).workloadId, protocolBinding: "JSONRPC", protocolVersion: "1.0",
    }]);
    expect(strict.capabilities).toEqual({ streaming: false, pushNotifications: false, extendedAgentCard: false });
    expect(strict.securitySchemes).toEqual({
      wag: { httpAuthSecurityScheme: { scheme: "bearer", bearerFormat: "oauth-wag+jwt", description: expect.any(String) } },
    });
    expect(strict.securityRequirements).toEqual([{ schemes: { wag: { list: ["a2a:request", "a2a:read-own"] } } }]);
    expect(JSON.stringify(strict)).not.toMatch(/private|agent\.local|\/tmp\//);
    const legacy = a2aAgentCardFromScoutCard(scoped, { url, wireFormat: "legacy" });
    expect(legacy).toMatchObject({
      url, protocolVersion: "0.3", preferredTransport: "JSONRPC",
      supportedInterfaces: [{ url, transport: "http" }], capabilities: { stateTransitionHistory: false },
      securitySchemes: { wag: { type: "http" } }, security: [{ wag: ["a2a:request", "a2a:read-own"] }],
    });
    expect(() => readCard(legacy)).toThrow("Unknown field");
    expect(() => a2aAgentCardFromScoutCard(card, { url, strict: true, protocolVersion: "0.3" })).toThrow("1.x");
    expect(() => a2aAgentCardFromScoutCard(card, { url, wireFormat: "legacy", protocolVersion: "1.0" })).toThrow("pre-1.0");
    expect(() => a2aAgentCardFromScoutCard(scoped, { url: "file:///private", strict: true })).toThrow("Unsafe");

    const keyed = a2aAgentCardFromScoutCard({
      ...card, securitySchemes: { key: { type: "apiKey", name: "X-Key", in: "header" } },
      securityRequirements: [["key"]],
    }, { url, strict: true });
    expect(keyed.securitySchemes).toEqual({ key: { apiKeySecurityScheme: { name: "X-Key", location: "header" } } });
    expect(keyed.securityRequirements).toEqual([{ schemes: { key: { list: [] } } }]);
    expect(() => a2aAgentCardFromScoutCard({
      ...card, securitySchemes: { unrecognized: { type: "unknown" } },
    }, { url, strict: true })).toThrow("security scheme");
  });

  test("strict consumer rejects each previous nested field, not only top-level ones", () => {
    const url = "https://a2a.openscout.app/t/acme/ai_review";
    const exposure = {
      workloadId: "wl_review", scope: "team", teamId: "acme", slug: "ai_review",
      posture: "approve-on-effect", cardVisibility: "members", offlineQueue: "reject",
    } as const;
    expect(buildScopedA2AUrl(exposure, "https://a2a.openscout.app")).toBe(url);
    const scoutCard = {
      id: "agent.local", agentId: "agent.local", definitionId: "agent", displayName: "Reviewer", handle: "reviewer",
      projectRoot: "/private/project", currentDirectory: "/private/project", harness: "claude", transport: "tmux",
      createdAt: 1, brokerRegistered: true, exposure,
      provider: { organization: "Acme", url: "https://acme.invalid" },
    } as Omit<ScoutAgentCard, "returnAddress"> as ScoutAgentCard;
    const strict = a2aAgentCardFromScoutCard(scoutCard, { url, wireFormat: "strict" });
    readCard(JSON.parse(JSON.stringify(strict)));
    expect(projectA2APart({ url: `${url}/report` }, { strict: true })).toEqual({ url: `${url}/report` });

    const wag = required(strict.securitySchemes).wag;
    if (!("httpAuthSecurityScheme" in wag)) throw new Error("Expected HTTP auth");
    const previous = {
      provider: { provider: { ...strict.provider, name: "Acme" } },
      capabilities: { capabilities: { ...strict.capabilities, stateTransitionHistory: false } },
      "supportedInterfaces[0]": { supportedInterfaces: [{ ...strict.supportedInterfaces[0], transport: "http" }] },
      "skills[0]": { skills: [{ ...strict.skills[0], security: [] }] },
      "securitySchemes.wag": { securitySchemes: { wag: { ...wag, type: "http" } } },
      "securitySchemes.wag.httpAuthSecurityScheme": {
        securitySchemes: { wag: { httpAuthSecurityScheme: { ...wag.httpAuthSecurityScheme, in: "header" } } },
      },
      "securityRequirements[0].schemes.wag": { securityRequirements: [{ schemes: { wag: ["a2a:request"] } }] },
    };
    for (const [path, patch] of Object.entries(previous)) {
      const candidate = Object.assign(structuredClone(strict), patch);
      expect(() => readCard(candidate), path).toThrow();
    }
  });

  test("an unexposed agent has no scoped URL and its strict card carries no local selectors", () => {
    const scoutCard = {
      id: "agent.local", agentId: "agent.local", definitionId: "agent", displayName: "Local", handle: "local",
      selector: "@local", projectRoot: "/private/project", currentDirectory: "/private/project",
      harness: "claude", transport: "tmux", sessionId: "private-session", createdAt: 1, brokerRegistered: true,
      metadata: { privateNote: "private" },
      exposure: {
        workloadId: "wl_local", scope: "machine", posture: "approve-on-effect",
        cardVisibility: "private", offlineQueue: "reject",
      },
    } as Omit<ScoutAgentCard, "returnAddress"> as ScoutAgentCard;
    expect(buildScopedA2AUrl(required(scoutCard.exposure), "https://a2a.openscout.app")).toBeNull();
    const strict = a2aAgentCardFromScoutCard(scoutCard, { url: "http://127.0.0.1:43110/a2a", strict: true });
    readCard(JSON.parse(JSON.stringify(strict)));
    expect(strict).not.toHaveProperty("securitySchemes");
    expect(JSON.stringify(strict)).not.toMatch(/private|@local|tmux|claude/);
  });
});
