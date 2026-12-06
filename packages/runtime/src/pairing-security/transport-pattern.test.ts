import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadOrCreateNodeIdentity } from "../node-identity.ts";
import { pairingTrustOwner } from "./trust-owner.ts";
import { generateKeyPair, type HandshakePattern } from "./noise.ts";
import { SecureTransport } from "./transport.ts";

const roots: string[] = [];
const saved = { ...process.env };

afterEach(() => {
  for (const key of ["OPENSCOUT_PAIRING_HOME", "OPENSCOUT_SUPPORT_DIRECTORY", "OPENSCOUT_INSTANCE"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function isolatePairingStore(): void {
  const root = mkdtempSync(join(tmpdir(), "pairing-transport-pattern-"));
  roots.push(root);
  const store = join(root, "pairing");
  const support = join(root, "support");
  mkdirSync(store, { mode: 0o700 });
  process.env.OPENSCOUT_PAIRING_HOME = store;
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = support;
  process.env.OPENSCOUT_INSTANCE = "transport-pattern-test";
  loadOrCreateNodeIdentity(support);
  pairingTrustOwner().pairingAuthorityStamp();
}

/**
 * The responder is set up as the bridge sets it up (relay: a guessed XX or IK;
 * direct: the XXhfs default), and the phone opens with its own pattern.
 */
function handshake(responderPattern: HandshakePattern | undefined, initiatorPattern: HandshakePattern) {
  isolatePairingStore();
  const host = generateKeyPair();
  const queue: Array<{ to: "server" | "client"; data: string | Uint8Array }> = [];
  const errors: Error[] = [];
  let postQuantum = false;
  const server = new SecureTransport(
    { send: (data) => queue.push({ to: "client", data }) },
    "responder",
    host,
    { onReady: (_key, info) => { postQuantum = info.postQuantum; }, onError: (error) => errors.push(error) },
    { ...(responderPattern ? { pattern: responderPattern } : {}), trustOnComplete: false, skipTrustWrite: () => true },
  );
  const client = new SecureTransport(
    { send: (data) => queue.push({ to: "server", data }) },
    "initiator",
    generateKeyPair(),
    { onError: (error) => errors.push(error) },
    {
      pattern: initiatorPattern,
      ...(initiatorPattern.startsWith("IK") ? { remoteStaticKey: host.publicKey } : {}),
      trustOnComplete: false,
      skipTrustWrite: () => true,
    },
  );
  while (queue.length) {
    const next = queue.shift()!;
    (next.to === "server" ? server : client).receive(next.data);
  }
  return { server, client, errors, postQuantum: () => postQuantum };
}

for (const [responder, initiator] of [
  ["IK", "XXhfs"],
  ["IKhfs", "XXhfs"],
  ["XX", "IKhfs"],
  [undefined, "IKhfs"],
  [undefined, "XXhfs"],
  ["IK", "IKhfs"],
] as const) {
  test(`a ${responder ?? "default"} responder completes a post-quantum ${initiator} handshake`, () => {
    const run = handshake(responder, initiator);
    expect(run.errors.map((error) => error.message)).toEqual([]);
    expect(run.server.isReady()).toBe(true);
    expect(run.client.isReady()).toBe(true);
    expect(run.postQuantum()).toBe(true);
  });
}
