import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHarnessLoginManager } from "./broker-harness-login.js";

function fixture(ttlMs?: number, signedIn = false) {
  const children: ReturnType<typeof child>[] = [];
  const requests: string[] = [];
  function child(command: string, args: string[], browser: string) {
    return Object.assign(new EventEmitter(), {
      command, args, browser, stdout: new PassThrough(), stderr: new PassThrough(),
      killed: false, kill() { this.killed = true; },
    });
  }
  const manager = createHarnessLoginManager({
    ttlMs,
    signedIn: async () => signedIn,
    spawn(...args) {
      const process = child(...args);
      children.push(process);
      return process as never;
    },
    fetch: (async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe("manual");
      requests.push(url);
      return new Response(null, { status: 302 });
    }) as typeof fetch,
  });
  return { manager, children, requests };
}

test("Claude accepts one matching callback at the native loopback port and rechecks auth", async () => {
  const { manager, children, requests } = fixture();
  const { id } = await manager.start({ harness: "claude", sso: true, email: "test@example.org" });
  expect(children[0].args).toEqual(["auth", "login", "--sso", "--email", "test@example.org"]);
  expect(children[0].browser).toBe("true");
  const url = "https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A43210%2Fcallback&state=abc";
  children[0].stdout.write(url.slice(0, -1));
  children[0].stdout.write("c\n");
  expect(manager.status(id).verificationUrl).toBe(url);
  await expect(manager.deliverCallback(id, { code: "x", state: "ab" })).rejects.toThrow();
  expect(requests).toHaveLength(0);
  const payload = { code: "a&b", state: "abc", port: 4000 };
  expect((await manager.deliverCallback(id, payload)).status).toBe("verifying");
  await expect(manager.deliverCallback(id, payload)).rejects.toThrow();
  expect(requests).toEqual(["http://127.0.0.1:43210/callback?code=a%26b&state=abc"]);
  children[0].emit("exit", 0);
  expect(children[1].args).toEqual(["auth", "status"]);
  children[1].emit("exit", 0);
  expect(manager.status(id)).toEqual({ id, harness: "claude", status: "completed" });
});

test("Codex exposes only the device challenge; failed verification is not success", async () => {
  const { manager, children } = fixture();
  await expect(manager.start({ harness: "unknown" })).rejects.toThrow();
  await expect(manager.start({ harness: "codex", console: true })).rejects.toThrow();
  const { id } = await manager.start({ harness: "codex" });
  await expect(manager.start({ harness: "codex" })).rejects.toThrow();
  expect(children[0].args).toEqual(["login", "--device-auth"]);
  expect(children[0].browser).toBe("false");
  const verificationUrl = "https://auth.openai.com/codex/device";
  children[0].stderr.write("private output\n" + verificationUrl + "\n\x1b[94mABCD-12345\x1b[0m\n");
  expect(manager.status(id)).toEqual({ id, harness: "codex", status: "awaiting_user", verificationUrl, userCode: "ABCD-12345" });
  children[0].emit("exit", 0);
  expect(children[1].args).toEqual(["login", "status"]);
  children[1].emit("exit", 1);
  expect(manager.status(id).status).toBe("failed");
});

test("unsafe redirects cannot relay; cancellation, expiry and shutdown stop children", async () => {
  const { manager, children, requests } = fixture(5);
  const { id } = await manager.start({ harness: "claude" });
  children[0].stdout.write("https://claude.ai/oauth/authorize?redirect_uri=http://example.org:4000/callback&state=a\n");
  await expect(manager.deliverCallback(id, { state: "a", code: "b" })).rejects.toThrow();
  expect(requests).toHaveLength(0);
  expect(manager.cancel(id).status).toBe("cancelled");
  children[0].emit("exit", 0);
  const next = await manager.start({ harness: "claude" });
  await Bun.sleep(15);
  expect(manager.status(next.id).status).toBe("expired");
  await manager.start({ harness: "codex" });
  manager.shutdown();
  expect(children.map(c => c.killed)).toEqual([true, true, true]);
});

test("an existing login is preserved unless explicitly forced", async () => {
  const { manager, children } = fixture(undefined, true);
  for (const harness of ["codex", "claude"]) {
    await expect(manager.start({ harness })).rejects.toMatchObject({ code: "already_signed_in" });
  }
  expect(children).toHaveLength(0);
  await manager.start({ harness: "codex", force: true });
  expect(children[0].args).toEqual(["login", "--device-auth"]);
  manager.shutdown();
});
