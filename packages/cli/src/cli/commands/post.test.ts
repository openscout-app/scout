import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptBrokerAttributionKey, forgetAdoptedBrokerAttributionKey } from "@openscout/runtime/broker-api";
import { createScoutCommandContext } from "../context.ts";
import { runPostCommand } from "./post.ts";
const originalFetch = globalThis.fetch;
const previousEnv = {
  url: process.env.OPENSCOUT_BROKER_URL,
  socket: process.env.OPENSCOUT_BROKER_SOCKET_PATH,
  socketOnly: process.env.OPENSCOUT_BROKER_SOCKET_ONLY,
};
const restoreEnv = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
// `scout post` prefers the local runtime's Unix socket, which a replaced fetch
// cannot intercept. A remote URL has no local socket, so every request goes
// through fetch; the missing socket path keeps a regression off the host too.
beforeEach(() => {
  delete process.env.OPENSCOUT_BROKER_SOCKET_ONLY;
  process.env.OPENSCOUT_BROKER_URL = "https://post.test";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/scout-post-test.sock";
  globalThis.fetch = (() => { throw new Error("unexpected fetch"); }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnv("OPENSCOUT_BROKER_URL", previousEnv.url);
  restoreEnv("OPENSCOUT_BROKER_SOCKET_PATH", previousEnv.socket);
  restoreEnv("OPENSCOUT_BROKER_SOCKET_ONLY", previousEnv.socketOnly);
  forgetAdoptedBrokerAttributionKey();
});
test("post sends text, file, links and milestone with the ordinary sender and current session", async () => {
  let body: unknown; let url: string | undefined;
  globalThis.fetch = (async (input, init) => { url = String(input); body = JSON.parse(String(init?.body)); return Response.json({ post: { id: "post-one" } }, { status: 201 }); }) as typeof fetch;
  const output: string[] = [];
  await runPostCommand(createScoutCommandContext({ cwd: "/work/project", env: { OPENSCOUT_AGENT: "agent-test", CLAUDE_CODE_SESSION_ID: "session-test" }, stdout: line => output.push(line) }), ["The header ships", "--file", "shot.png", "--link=https://example.test/pr/1", "--milestone"]);
  expect(url).toBe("https://post.test/v1/posts");
  expect(body).toEqual({ text: "The header ships", file: "/work/project/shot.png", links: [{ url: "https://example.test/pr/1" }], milestone: true, caller: { actorId: "agent-test", currentDirectory: "/work/project", metadata: { sessionId: "session-test", harness: "claude" } } });
  expect(output.join("\n")).toContain("post-one");
});
test("post routes through requestScoutBrokerJson and signs with adopted operator attribution", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-post-attr-"));
  const keyFile = join(dir, "operator-attribution.key");
  writeFileSync(keyFile, `${"ab".repeat(32)}\n`, { mode: 0o600 });
  const env: Record<string, string | undefined> = { OPENSCOUT_ATTRIBUTION_KEY_FILE: keyFile };
  expect(adoptBrokerAttributionKey(env)).toBe(true);
  let postHeaders: Record<string, string> | undefined;
  globalThis.fetch = (async (input, init) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === "/v1/node") {
      return Response.json({ id: "node-1", card: { keyId: "key-post-test" } });
    }
    postHeaders = Object.fromEntries(new Headers(init?.headers).entries());
    return Response.json({ post: { id: "post-signed" } }, { status: 201 });
  }) as typeof fetch;
  try {
    const output: string[] = [];
    await runPostCommand(createScoutCommandContext({ cwd: "/work/project", env: { OPENSCOUT_AGENT: "operator" }, stdout: line => output.push(line) }), ["Signed post"]);
    expect(postHeaders?.["x-openscout-local-admin"]).toBeTruthy();
    expect(output.join("\n")).toContain("post-signed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("post validates arguments and prints its guidance without fetching", async () => {
  globalThis.fetch = (() => { throw new Error("unexpected fetch"); }) as unknown as typeof fetch;
  const output: string[] = []; const context = createScoutCommandContext({ stdout: line => output.push(line) });
  await runPostCommand(context, ["--help"]); expect(output.join("\n")).toContain("Don't post acknowledgements");
  for (const args of [[], ["x", "--bad"], ["x", "--file"], ["x", "--text-file", "y"]]) await expect(runPostCommand(context, args)).rejects.toThrow("Usage:");
});
