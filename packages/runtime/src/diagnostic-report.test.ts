import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { collectDiagnosticReport, submitDiagnosticReport, submitPreparedDiagnosticReport, diagnosticLogLines, redactDiagnosticText, reporterHarness, detectFeedbackImageMime, FEEDBACK_SIGNATURE_DOMAIN, MAX_REPORT_SCREENSHOTS, MAX_REPORT_SCREENSHOT_BYTES } from "./diagnostic-report";
import { createHash } from "node:crypto";
import { verifyNodeSignature, nodeKeyId } from "./node-identity";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "scout-report-")); roots.push(root);
  const supportDirectory = join(root, "support"), controlHome = join(root, "control");
  await mkdir(join(supportDirectory, "logs/base"), { recursive: true });
  await mkdir(controlHome);
  return { supportDirectory, controlHome };
}
test("captures the Mini failure shape without exporting journal bodies; tolerates missing broker/SQLite", async () => {
  const opts = await fixture();
  await writeFile(join(opts.controlHome, "broker-journal.jsonl"), [
    { kind: "message.create", message: { body: "PRIVATE CONVERSATION" } },
    { kind: "node.upsert", node: { nodeId: "studio-lab-3", endpoints: ["https://127.0.0.1:43111?token=secret"] } },
  ].map((v) => JSON.stringify(v)).join("\n") + "\n");
  await writeFile(join(opts.supportDirectory, "logs/base/broker.stderr.log"), "[broker] sqlite projection unavailable (degraded): NOT NULL constraint failed: nodes.id\nPRIVATE TOOL OUTPUT\n");
  const report = await collectDiagnosticReport(opts);
  const text = JSON.stringify(report);
  expect(text).toContain("invalidNodes\\\":1");
  expect(text).toContain("nodes.id");
  expect(text).toContain("nodeId");
  expect(text).not.toContain("PRIVATE CONVERSATION");
  expect(text).not.toContain("PRIVATE TOOL OUTPUT");
  expect(text).not.toContain("token=secret");
  expect(report.context.lastError).toContain("nodes.id");
});
test("redacts common credentials, home paths, URL credentials and queries", () => {
  const output = redactDiagnosticText('Bearer abc123 password="private pass" api_key=abcdef sk-proj-secret123 https://user:pass@host/a?auth=secret#key /Users/alice/work');
  for (const secret of ["abc123", "private pass", "abcdef", "secret123", "user:pass", "auth=secret", "alice"]) expect(output).not.toContain(secret);
});
test("bounds tails and filters transcript/payload lines", () => {
  const text = Array.from({ length: 200 }, (_, i) => `[broker] sqlite projection unavailable: failure ${i}`).join("\n") + '\nTypeError: payload="PRIVATE"\n';
  const lines = diagnosticLogLines(text);
  expect(lines).toHaveLength(100);
  expect(lines[0]).toContain("100");
  expect(lines.join("\n")).not.toContain("PRIVATE");
});
test("private local copy exists before upload and survives rejection", async () => {
  const opts = await fixture();
  const receipt = await submitDiagnosticReport({ ...opts, message: "token=verysecret", diagnostics: false,
    fetch: (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const path = join(opts.supportDirectory, "reports", `${body.id}.json`);
      expect(await readFile(path, "utf8")).not.toContain("verysecret");
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      throw new Error("offline");
    }) as typeof fetch,
  });
  expect(receipt.status).toBe("saved");
  expect(receipt.error).toContain("offline");
  expect(await readFile(receipt.localPath, "utf8")).toContain(receipt.id);
});
test("only matching server acknowledgement reports success", async () => {
  const opts = await fixture();
  const fake = (async (_url, init) => Response.json({ success: true, id: JSON.parse(String(init?.body)).id })) as typeof fetch;
  expect((await submitDiagnosticReport({ ...opts, diagnostics: false, fetch: fake })).status).toBe("uploaded");
  const wrong = (async () => Response.json({ success: true, id: "wrong" })) as typeof fetch;
  expect((await submitDiagnosticReport({ ...opts, diagnostics: false, fetch: wrong })).status).toBe("saved");
});
test("sends the exact prepared preview and retries its private copy without recollecting", async () => {
  const opts = await fixture();
  const report = await collectDiagnosticReport({ ...opts, client: "web", diagnostics: false, message: "api_key=secret feedback" });
  delete report.apps.collector!.pid;
  const preview = JSON.stringify(report, null, 2);
  let calls = 0;
  const send = (async (_url, init) => {
    expect(init?.body).toBe(preview);
    expect(String(init?.body)).not.toContain("secret");
    expect(String(init?.body)).not.toContain('"pid"');
    if (++calls === 1) throw new Error("offline");
    return Response.json({ success: true, id: report.id });
  }) as typeof fetch;
  const first = await submitPreparedDiagnosticReport(report, { ...opts, fetch: send });
  expect(first.status).toBe("saved");
  await writeFile(join(opts.supportDirectory, "logs/base/broker.stderr.log"), "TypeError: NEW PRIVATE LOG\n");
  const second = await submitPreparedDiagnosticReport(report, { ...opts, fetch: send });
  expect(second.status).toBe("uploaded");
  expect(second.localPath).toBe(first.localPath);
  expect(await readFile(second.localPath, "utf8")).toBe(preview);
  expect((await stat(second.localPath)).mode & 0o777).toBe(0o600);
});
test("prepared submissions refuse unsafe IDs and changed saved copies before upload", async () => {
  const opts = await fixture();
  const report = await collectDiagnosticReport({ ...opts, diagnostics: false });
  const never = (() => { throw new Error("must not upload"); }) as typeof fetch;
  await expect(submitPreparedDiagnosticReport({ ...report, id: "../outside" }, { ...opts, fetch: never })).rejects.toThrow("Invalid diagnostic report ID");
  const saved = await submitPreparedDiagnosticReport(report, { ...opts, localOnly: true });
  await writeFile(saved.localPath, "changed");
  await expect(submitPreparedDiagnosticReport(report, { ...opts, fetch: never })).rejects.toThrow("does not match");
  expect(await readFile(saved.localPath, "utf8")).toBe("changed");
});
test("local-only and note-only never read logs or upload", async () => {
  const opts = await fixture();
  const receipt = await submitDiagnosticReport({ ...opts, diagnostics: false, noteOnly: true, reporter: { host: "private-host" }, localOnly: true, message: "UX feedback", fetch: (() => { throw new Error("must not fetch"); }) as typeof fetch });
  const report = JSON.parse(await readFile(receipt.localPath, "utf8"));
  expect(report.apps).toEqual({});
  expect(Object.values(report.system)).toEqual(["", "", "", ""]);
  expect(report.context.userDescription).toBe("UX feedback");
  expect(report.logs).toEqual([]);
  expect(report.context.reportSections).toEqual([]);
});
test("reads SQLite evidence without changing application data", async () => {
  const opts = await fixture();
  const path = join(opts.controlHome, "control-plane.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE nodes (id TEXT, name TEXT, last_seen_at INTEGER); INSERT INTO nodes VALUES ('mini', 'mini', 123)");
  db.close();
  const before = await readFile(path);
  const report = await collectDiagnosticReport(opts);
  expect(JSON.stringify(report)).toContain("mini");
  expect(await readFile(path)).toEqual(before);
});
test("labels the filing client and records a redacted sender without reading logs", async () => {
  const opts = await fixture();
  const receipt = await submitDiagnosticReport({
    ...opts, diagnostics: false, localOnly: true, message: "chat composer clips on iPhone",
    client: "mcp",
    reporter: { agentName: "openscout-bartok", harness: "codex", project: "openscout", host: "arts mini", sessionId: " ", agentId: undefined },
  });
  const report = JSON.parse(await readFile(receipt.localPath, "utf8"));
  expect(report.context.source).toBe("Scout mcp v1");
  expect(report.logs).toEqual([]);
  expect(report.context.reportSections).toEqual([{
    id: "reporter", title: "Sender",
    entries: [
      { label: "agentName", value: "openscout-bartok" },
      { label: "harness", value: "codex" },
      { label: "project", value: "openscout" },
      { label: "host", value: "arts mini" },
    ],
  }]);
});
test("unlabelled callers keep the v1 source string", async () => {
  const opts = await fixture();
  const receipt = await submitDiagnosticReport({ ...opts, diagnostics: false, localOnly: true, message: "note" });
  expect(JSON.parse(await readFile(receipt.localPath, "utf8")).context.source).toBe("Scout diagnostics v1");
});

test("reporterHarness names the harness under a Scout-managed agent", () => {
  expect(reporterHarness({ OPENSCOUT_AGENT: "hudson.main", CLAUDECODE: "1" })).toBe("claude");
  expect(reporterHarness({ OPENSCOUT_AGENT: "session-grok", OPENSCOUT_MANAGED_AGENT: "1", GROK_AGENT: "1", GROK_SESSION_ID: "g1" })).toBe("grok");
  expect(reporterHarness({ OPENSCOUT_AGENT: "session-kimi", OPENSCOUT_MANAGED_AGENT: "1", OPENSCOUT_HARNESS: "kimi" })).toBe("kimi");
  expect(reporterHarness({ OPENSCOUT_AGENT: "session-opencode", OPENSCOUT_MANAGED_AGENT: "1", OPENCODE: "1" })).toBe("opencode");
  expect(reporterHarness({ OPENSCOUT_AGENT: "hudson.main" })).toBe("scout");
  expect(reporterHarness({})).toBeUndefined();
});

const TINY_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const TINY_WEBP = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);

test("detectFeedbackImageMime checks magic bytes for PNG, JPEG, and WebP only", () => {
  expect(detectFeedbackImageMime(TINY_PNG)).toBe("image/png");
  expect(detectFeedbackImageMime(TINY_JPEG)).toBe("image/jpeg");
  expect(detectFeedbackImageMime(TINY_WEBP)).toBe("image/webp");
  expect(detectFeedbackImageMime(Buffer.from("<svg></svg>"))).toBeNull();
  expect(detectFeedbackImageMime(Buffer.from("plain text"))).toBeNull();
});

test("attaches up to 4 validated screenshots, signs upload with Ed25519 host identity, and preserves server 429 detail", async () => {
  const opts = await fixture();
  const shotA = join(opts.supportDirectory, "before shot.png");
  const shotB = join(opts.supportDirectory, "after.jpg");
  await writeFile(shotA, TINY_PNG);
  await writeFile(shotB, TINY_JPEG);

  let capturedHeaders: Record<string, string> = {};
  let capturedBody = "";
  const receipt = await submitDiagnosticReport({
    ...opts,
    diagnostics: false,
    message: "Two screenshots attached",
    images: [shotA, shotB],
    fetch: (async (_url, init) => {
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      capturedBody = String(init?.body ?? "");
      const parsed = JSON.parse(capturedBody);
      return Response.json({ success: true, id: parsed.id });
    }) as typeof fetch,
  });

  expect(receipt.status).toBe("uploaded");
  expect(receipt.screenshotCount).toBe(2);
  const parsed = JSON.parse(capturedBody);
  expect(parsed.screenshots).toHaveLength(2);
  expect(parsed.screenshots[0]).toMatchObject({
    filename: "before-shot.png",
    mimeType: "image/png",
    sizeBytes: TINY_PNG.byteLength,
    dataBase64: TINY_PNG.toString("base64"),
  });
  expect(parsed.screenshots[1]).toMatchObject({
    filename: "after.jpg",
    mimeType: "image/jpeg",
    sizeBytes: TINY_JPEG.byteLength,
  });

  const publicKey = capturedHeaders["x-scout-node-public-key"]!;
  const keyId = capturedHeaders["x-scout-node-key"]!;
  const timestamp = capturedHeaders["x-scout-timestamp"]!;
  const signature = capturedHeaders["x-scout-signature"]!;
  expect(keyId).toBe(nodeKeyId(publicKey));
  const bodyHash = createHash("sha256").update(capturedBody, "utf8").digest("hex");
  expect(verifyNodeSignature(publicKey, `${FEEDBACK_SIGNATURE_DOMAIN}\n${timestamp}\n${bodyHash}`, signature)).toBe(true);

  const limited = await submitDiagnosticReport({
    ...opts,
    diagnostics: false,
    message: "over daily cap",
    fetch: (async () => Response.json(
      { success: false, error: "Daily feedback limit reached (10 reports / 24h)." },
      { status: 429 },
    )) as typeof fetch,
  });
  expect(limited.status).toBe("saved");
  expect(limited.error).toContain("429");
  expect(limited.error).toContain("Daily feedback limit reached");
});

test("rejects >4 screenshots, non-image files, and oversized screenshots fail-closed", async () => {
  const opts = await fixture();
  const valid = join(opts.supportDirectory, "ok.png");
  const bogus = join(opts.supportDirectory, "fake.png");
  const huge = join(opts.supportDirectory, "huge.png");
  await writeFile(valid, TINY_PNG);
  await writeFile(bogus, "not actually a png");
  const bigBuf = Buffer.alloc(MAX_REPORT_SCREENSHOT_BYTES + 16);
  TINY_PNG.copy(bigBuf);
  await writeFile(huge, bigBuf);

  await expect(collectDiagnosticReport({
    ...opts, diagnostics: false, images: Array.from({ length: MAX_REPORT_SCREENSHOTS + 1 }, () => valid),
  })).rejects.toThrow(/At most 4 screenshots/);
  await expect(collectDiagnosticReport({ ...opts, diagnostics: false, images: [bogus] }))
    .rejects.toThrow(/Unsupported screenshot format/);
  await expect(collectDiagnosticReport({ ...opts, diagnostics: false, images: [huge] }))
    .rejects.toThrow(/exceeds/);
});

test("attaches saved Scout auth token only to trusted OpenScout/loopback feedback endpoints and redacts osdist tokens", async () => {
  const opts = await fixture();
  expect(redactDiagnosticText("token osdist_secret1234567890")).toBe("token [REDACTED TOKEN]");

  let trustedAuth: string | null = null;
  await submitDiagnosticReport({
    ...opts,
    diagnostics: false,
    message: "signed in report",
    authToken: "osdist_test_token_123",
    endpoint: "https://api.openscout.app/api/feedback",
    fetch: (async (_url, init) => {
      trustedAuth = new Headers(init?.headers).get("authorization");
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({ success: true, id: parsed.id });
    }) as typeof fetch,
  });
  expect(trustedAuth).toBe("Bearer osdist_test_token_123");

  let untrustedAuth: string | null = "unexpected";
  await submitDiagnosticReport({
    ...opts,
    diagnostics: false,
    message: "custom endpoint must not receive Scout auth token",
    authToken: "osdist_test_token_123",
    endpoint: "https://feedback.third-party.example/api/feedback",
    fetch: (async (_url, init) => {
      untrustedAuth = new Headers(init?.headers).get("authorization");
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({ success: true, id: parsed.id });
    }) as typeof fetch,
  });
  expect(untrustedAuth).toBeNull();
});
