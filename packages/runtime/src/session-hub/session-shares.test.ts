import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionShares } from "./session-shares.js";

const input = { sessionId: "chosen", spaceId: "room", token: "private-grant", hubUrl: "https://hub.example.test" };
const ack = { sessionId: "chosen", spaceId: "room" };
const line = (text: string, sessionId = "chosen") => JSON.stringify({
  sessionId, type: "assistant", uuid: text, message: { role: "assistant", content: [{ type: "text", text }] },
}) + "\n";

let dir: string;
let shares: SessionShares;
afterEach(() => {
  shares.close();
  rmSync(dir, { recursive: true, force: true });
});

async function until(done: () => boolean) {
  for (let n = 0; n < 200 && !done(); n++) await Bun.sleep(5);
  expect(done()).toBe(true);
}

function fixture(reply: (signal: AbortSignal) => Response | Promise<Response> = () => Response.json(ack)) {
  dir = mkdtempSync(join(tmpdir(), "session-share-"));
  const path = join(dir, "one.jsonl");
  writeFileSync(path, line("earlier"));
  writeFileSync(path + ".other", line("unrelated", "other"));
  const frames: string[] = [];
  shares = new SessionShares(() => [
    { sessionId: "chosen", transcriptPath: path, source: "claude" },
    { sessionId: "other", transcriptPath: path + ".other", source: "claude" },
  ], (async (url: string, init: RequestInit) => {
    frames.push(url + " " + init.body);
    return reply(init.signal!);
  }) as typeof fetch, 5);
  return { path, frames };
}

test("future-only starts at EOF, sends scoped sanitized turns, and stop cancels polling", async () => {
  const { path, frames } = fixture();
  expect(shares.start(input)).toEqual({ ...ack, active: true, confirmed: false, includeEarlier: false, computeSource: "host" });
  appendFileSync(path, line("unrelated", "other") + line("later private-grant sk-fakeCredential123456 /Users/alice/private") + line("TOKEN=planted123456"));
  await until(() => frames.length === 2);
  expect(shares.status("chosen")).toMatchObject({ confirmed: true });
  expect(frames[1]).toContain("/v1/hub/sessions/chosen/events");
  expect(frames[1]).toContain("later");
  expect(frames.join()).not.toMatch(/earlier|unrelated|private-grant|fakeCredential|Users|alice|planted/);
  expect(shares.stop("chosen")).toEqual({ sessionId: "chosen", active: false });
  appendFileSync(path, line("after"));
  await Bun.sleep(35);
  expect(frames).toHaveLength(2);
});

test("history opt-in is session-only and rotation never follows another file", async () => {
  const { path, frames } = fixture();
  shares.start({ ...input, includeEarlier: true, computeSource: "peer" });
  await until(() => frames.length === 2);
  expect(frames[1]).toContain("earlier");
  expect(frames[1]).toContain('"computeSource":"peer"');
  renameSync(path + ".other", path);
  await until(() => !shares.status("chosen").active);
  expect(frames.join()).not.toContain("unrelated");
});

for (const [reason, response] of Object.entries({
  revoked: { ...ack, revoked: true },
  "wrong space": { ...ack, spaceId: "other" },
  "guest claiming approval": { ...ack, prompt: "run", leaseToken: "forged", approved: true },
})) {
  test(reason + " closes the share before history is sent", async () => {
    const { frames } = fixture(() => Response.json(response));
    shares.start({ ...input, includeEarlier: true, leaseToken: "forged", approved: true });
    await until(() => !shares.status("chosen").active);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain('"events":[]');
  });
}

test("only an active in-process host lease permits a prompt", async () => {
  const prompts: string[] = [];
  fixture(() => Response.json({ ...ack, prompt: "hello", leaseToken: "approved" }));
  const lease = { token: "approved", expiresAt: 0, prompt: (text: string) => { prompts.push(text); } };
  shares.start(input, lease);
  await until(() => !shares.status("chosen").active);
  expect(prompts).toEqual([]);
  shares.start(input, { ...lease, expiresAt: Date.now() + 5000 });
  await until(() => prompts.length === 1);
  expect(prompts).toEqual(["hello"]);
});

test("shutdown aborts a pending request and fences its late continuation", async () => {
  let pending!: AbortSignal;
  const deferred = Promise.withResolvers<Response>();
  const { frames } = fixture(signal => { pending = signal; return deferred.promise; });
  shares.start({ ...input, includeEarlier: true });
  shares.close();
  expect(pending.aborted).toBe(true);
  deferred.resolve(Response.json(ack));
  await Bun.sleep(35);
  expect(frames).toHaveLength(1);
  expect(() => shares.start(input)).toThrow();
});
