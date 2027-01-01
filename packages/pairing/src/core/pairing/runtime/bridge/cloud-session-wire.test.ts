import { expect, test } from "bun:test";

import { bridgeRouter } from "./router.ts";

const base = { bridge: {} as never, cwd: "/tmp/scout-cloud-wire-test" };
const trusted = { ...base, secureTransport: true, trustedPeer: true, deviceId: "dev-1" };
const start = { harness: "claude", prompt: "hello", idempotencyKey: "start-1" };

test("only an encrypted, trusted device reads cloud status or starts a session", async () => {
  for (const context of [
    { ...trusted, secureTransport: false },
    { ...trusted, trustedPeer: false },
    { ...trusted, deviceId: undefined },
  ]) {
    const caller = bridgeRouter.createCaller(context);
    await expect(caller.mobile.cloudStatus()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller.mobile.startCloudSession(start)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  }
});

test("a start with a file, or without a key, is rejected instead of starting without it", async () => {
  const { mobile } = bridgeRouter.createCaller(trusted);
  await expect(mobile.startCloudSession({ ...start, attachments: [{ id: "att-1", mediaType: "image/png" }] } as never))
    .rejects.toMatchObject({ code: "BAD_REQUEST" });
  const { idempotencyKey: _key, ...unkeyed } = start;
  await expect(mobile.startCloudSession(unkeyed as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await mobile.startCloudSession({ ...start, prompt: " " })).toMatchObject({ ok: false, code: "empty_prompt" });
});
