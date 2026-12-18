import { expect, test } from "bun:test";
import { createScoutCommandContext } from "../context.ts";
import { parseCallback, relay } from "./providers-login.ts";
import { parseProvidersCommandOptions, runProvidersCommand } from "./providers.ts";

test("login scopes options and validates callback destination and state", () => {
  expect(parseProvidersCommandOptions(["login", "claude", "--on", "worker", "--console", "--email", "a@example.org", "--no-open"]))
    .toMatchObject({ harness: "claude", mode: "console", host: "worker", noOpen: true });
  expect(() => parseProvidersCommandOptions(["login", "codex", "--sso"])).toThrow();
  expect(() => parseProvidersCommandOptions(["login", "claude", "--console", "--sso"])).toThrow();
  const target = "http://localhost:43000/callback";
  expect(parseCallback(target + "?code=a%26b&state=s", target, "s")).toEqual({ code: "a&b", state: "s" });
  expect(parseCallback(target + "?code=a&state=s&state=t", target, "s")).toBeNull();
  expect(parseCallback(target + "?code=a&state=t", target, "s")).toBeNull();
  expect(parseCallback(target + "/other?code=a&state=s", target, "s")).toBeNull();
});

test("an existing login reports the override without cancelling anything", async () => {
  const calls: string[] = [];
  await expect(runProvidersCommand(createScoutCommandContext({ isTty: false }), ["login", "codex"], {
    loginRequest: async (path, body) => {
      calls.push(path);
      expect(body).not.toHaveProperty("force");
      throw Object.assign(new Error("conflict"), { code: "already_signed_in" });
    },
  })).rejects.toThrow("already_signed_in: use --force");
  expect(calls).toEqual(["start"]);
});

test("remote device login prints a challenge and polls the same host", async () => {
  const id = crypto.randomUUID();
  const calls: unknown[] = [], output: string[] = [], prompts: string[] = [];
  const context = createScoutCommandContext({ isTty: false, stdout: s => output.push(s), stderr: s => prompts.push(s), outputMode: "json" });
  await runProvidersCommand(context, ["login", "codex", "--on", "worker", "--force"], {
    loginRequest: async (path, body) => {
      calls.push([path, body]);
      return path === "start" ? { id, status: "awaiting_user", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH" }
        : { id, status: "completed" };
    },
  });
  expect(calls).toEqual([["start", { harness: "codex", host: "worker", email: undefined, force: true }], [id + "?host=worker", undefined]]);
  expect(prompts[0]).toContain("ABCD-EFGH");
  expect(JSON.parse(output[0])).toMatchObject({ status: "completed" });
});

test("the temporary loopback listener forwards only one state-matched code", async () => {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const redirect = `http://127.0.0.1:${reservation.port}/callback`;
  await reservation.stop(true);
  const authorize = new URL("https://claude.ai/oauth/authorize");
  authorize.searchParams.set("redirect_uri", redirect);
  authorize.searchParams.set("state", "expected");
  const calls: object[] = [];
  const listener = await relay(createScoutCommandContext(), authorize, true, async payload => {
    calls.push(payload);
    return { id: "test", status: "verifying" };
  });
  try {
    expect(listener.bound).toBe(true);
    expect((await fetch(redirect + "?code=a&state=wrong")).status).toBe(400);
    const valid = redirect + "?code=b&state=expected";
    expect((await fetch(valid)).status).toBe(200);
    expect((await fetch(valid)).status).toBe(400);
    expect(calls).toEqual([{ code: "b", state: "expected" }]);
  } finally { listener.close(); }
});
