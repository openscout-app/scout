import { describe, expect, test } from "bun:test";
import type { PeerRejectionRecord } from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

import { buildInvocationLookupContent, renderInvocationLookupSummary } from "../../../mcp/helpers.ts";
import { waitInlineForAskReceipt } from "./ask-inline.ts";
import { classifyErrorOrigin, classifyFailedFlightOrigin, formatTargetHarnessError } from "./broker-capability.ts";

const rejection: PeerRejectionRecord = {
  status: 422, code: "invalid_bundle", errorOrigin: "scout_version", retryable: false, drift: "behind", versionMismatch: true,
  localBuild: { version: "0.11.2", buildSha: null }, peerBuild: { version: "0.10.0", buildSha: null },
};
const refused = "peer broker rejected invocation: 422 (invalid_bundle). Run `scout update` on studio, then send again. [origin=scout_version; retryable=false]";
const flight = (metadata: Record<string, unknown>, error: string) => ({
  id: "flt-1", invocationId: "inv-1", requesterId: "operator", targetAgentId: "helper", state: "failed", error, metadata,
});

describe("a flight another machine refused", () => {
  test("is not blamed on a harness that never ran", () => {
    expect(formatTargetHarnessError(refused)).toBe(refused);
    expect(classifyFailedFlightOrigin(flight({ peerRejection: rejection }, refused))).toEqual({ errorOrigin: "scout_version", retryable: false });
    expect(classifyFailedFlightOrigin(flight({}, "exit 1"))).toEqual({ errorOrigin: "target_harness", retryable: false });
    expect(formatTargetHarnessError("exit 1")).toContain("[origin=target_harness; Scout routing succeeded]");
  });

  test("carries its origin through an MCP flight lookup", () => {
    const result = buildInvocationLookupContent({
      currentDirectory: "/tmp", flightId: "flt-1", waitStatus: "terminal", flight: flight({ peerRejection: rejection }, refused), env: {},
    });
    expect(result).toMatchObject({ errorOrigin: "scout_version", retryable: false, error: refused });
    expect(renderInvocationLookupSummary(result)).toBe(refused);
  });

  test("carries its origin on an inline ask receipt", async () => {
    const { receipt } = await waitInlineForAskReceipt({
      receipt: { ok: true, state: "queued", ids: { invocationId: "inv-1", flightId: "flt-1" } },
      brokerUrl: "https://broker.test", timeoutSeconds: 1,
      waitForFlight: async () => flight({ peerRejection: rejection }, refused),
      getFlight: async () => null,
    });
    expect(receipt).toMatchObject({ state: "failed", error: { code: "flight_failed", message: refused, errorOrigin: "scout_version", retryable: false } });
  });
});

test("an MCP flight lookup names the calls the agent was refused, beside its answer", () => {
  const refusals = { permissionRefusals: [{ tool: "WebSearch", reason: "Nobody could decide it.", refusedBy: "scout", at: 1, count: 1 }] };
  const lookup = (state: string, metadata: Record<string, unknown>) => ({ flightId: "flt-1", found: true, output: "All done.", error: null,
    flight: { ...flight(metadata, ""), state, error: undefined } });
  expect(renderInvocationLookupSummary(lookup("completed", refusals))).toBe("All done.\n\nRefused call: WebSearch. Nobody could decide it.");
  expect(renderInvocationLookupSummary(lookup("completed", {}))).toBe("All done.");
  expect(renderInvocationLookupSummary(lookup("running", refusals))).toContain("Refused call: WebSearch. Nobody could decide it.");
});

test("a peer_rejected answer from the runtime keeps the peer's origin", () => {
  const answer = (body: unknown) => new ScoutBrokerHttpError(400, "/v1/messages", JSON.stringify(body), "peer_rejected");
  expect(classifyErrorOrigin(answer({ error: "peer_rejected", peerRejection: rejection }))).toEqual({ errorOrigin: "scout_version", retryable: false });
  expect(classifyErrorOrigin(answer({ error: "peer_rejected" }))).toEqual({ errorOrigin: "caller_input", retryable: false });
});
