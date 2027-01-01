import { expect, test } from "bun:test";

import { readPeerRejection, type PeerRejectionRecord } from "./peer-rejection.js";

const rejection: PeerRejectionRecord = {
  status: 422, code: "invalid_bundle", detail: "unknown field", errorOrigin: "scout_version", retryable: false,
  localBuild: { version: "0.11.2", buildSha: null }, peerBuild: { version: "0.10.0", buildSha: null },
  drift: "behind", versionMismatch: true, next: "Update the other machine.",
};

test("readPeerRejection returns a recorded refusal", () => {
  expect(readPeerRejection({ peerRejection: rejection })).toEqual(rejection);
});

test("readPeerRejection refuses a record that does not say whose problem it is", () => {
  for (const metadata of [undefined, null, {}, { peerRejection: null }, { peerRejection: [rejection] },
    { peerRejection: { ...rejection, errorOrigin: "target_harness" } }, { peerRejection: { ...rejection, status: "422" } }]) {
    expect(readPeerRejection(metadata)).toBeNull();
  }
  expect(readPeerRejection({ peerRejection: { ...rejection, drift: "sideways" } })?.drift).toBe("unknown");
});
