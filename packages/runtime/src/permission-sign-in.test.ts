import { afterEach, expect, test } from "bun:test";
import { registerSecretValue, resetSecretRegistryForTests } from "@openscout/agent-sessions/secret-redaction";
import { findSignInUrl, redactPromptText, showsDeviceLogin } from "./permission-sign-in.js";

afterEach(() => resetSecretRegistryForTests());

test("copies the sign-in URL a login command prints", () => {
  for (const [text, url] of [
    ["! First copy your one-time code: ABCD-1234\nOpen this URL: https://github.com/login/device.", "https://github.com/login/device"],
    ["To authenticate, visit:\n\n\thttps://login.tailscale.com/a/1b2c3d\n", "https://login.tailscale.com/a/1b2c3d"],
    ["Docs: https://example.com/help\nThen open (https://example.com/oauth2/authorize?client_id=a&state=b)", "https://example.com/oauth2/authorize?client_id=a&state=b"],
    ["enter the code at https://microsoft.com/devicelogin", "https://microsoft.com/devicelogin"],
    ["https://example.com/cli/login?session_id=1&token_name=laptop", "https://example.com/cli/login?session_id=1&token_name=laptop"],
    ["Listening on http://localhost:8976/oauth/callback\nOpen http://localhost:8976/login", "http://localhost:8976/login"],
  ] as const) expect(findSignInUrl(text)).toBe(url);
});

test("leaves out URLs that are unsafe, cut off, or not a sign-in page", () => {
  for (const text of [
    "Open http://example.com/login", "Open javascript:alert(1)//login", "Open https://user:pass@example.com/login",
    "Open https://example.com/login?access_token=abc", "Open https://example.com/oauth/callback?state=1",
    `Open https://example.com/login/${"ghp_"}${"a1B2".repeat(9)}`,
    "Open https://example.com/oauth/authorize?client_id=…", "Open https://example.com/oauth/authorize?client_id=abc...",
    `https://example.com/oauth/authorize?client_id=${"a".repeat(40)}\nb3f9&state=1`,
    "See https://github.com/example/authors and https://example.com/docs", undefined, "",
  ]) expect(findSignInUrl(text)).toBeUndefined();
});

test("never returns or shows a secret Scout has registered", () => {
  registerSecretValue("registered-value-123", "test");
  expect(findSignInUrl("https://example.com/login/registered-value-123")).toBeUndefined();
  expect(redactPromptText("curl -H 'Authorization: Bearer abcdefghijkl' https://example.com/registered-value-123"))
    .not.toMatch(/abcdefghijkl|registered-value-123/);
});

test("a device login needs both a code and a sign-in URL", () => {
  expect(showsDeviceLogin("Enter the code ABCD-1234 at https://example.com/device")).toBe(true);
  expect(showsDeviceLogin("curl https://example.com/oauth/authorize")).toBe(false);
  expect(showsDeviceLogin("Enter the code from the README")).toBe(false);
});
