import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { WorkspaceWatchConfigFile } from "@openscout/protocol";
import {
  WorkspaceSuggestionConflictError,
  WorkspaceSuggestionService,
  WorkspaceSuggestionStore,
  WorkspaceSuggestionValidationError,
  collectSafeLaneFiles,
  createCloudflareWorkersAiEngine,
  createVercelGatewayZdrEngine,
  escapeBidiAndInvisibleControls,
  extractAndAdmitWorkspaceItem,
  handleWorkspaceSuggestionRoute,
  parseWorkspaceWatchConfig,
  saveWorkspaceWatchConfig,
  loadWorkspaceWatchConfig,
  validateInertSuggestion,
  type RawGmailMessageInput,
  type RawGoogleChatMessageInput,
  type SuggestionEngine,
} from "./index.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

function sampleConfig(overrides: Partial<WorkspaceWatchConfigFile> = {}): WorkspaceWatchConfigFile {
  return {
    version: 1,
    enabled: true,
    pollIntervalMs: 120_000,
    dailyItemCap: 10,
    engine: "vercel-gateway-zdr",
    useJevGate: false,
    lanes: [
      { id: "scout-core", displayName: "Scout Core" },
      { id: "scout-ios", displayName: "Scout iOS" },
    ],
    rules: [
      {
        id: "partner-mail",
        enabled: true,
        source: "gmail",
        accountId: "acct-main",
        fromAddresses: ["alice@example.com"],
        ignoreBulkHeaders: true,
        defaultLaneId: "scout-core",
      },
      {
        id: "eng-chat",
        enabled: true,
        source: "google-chat",
        accountId: "acct-main",
        spaceIds: ["spaces/AAAA1234"],
        requireMention: true,
        ignoreBots: true,
        defaultLaneId: "scout-core",
      },
    ],
    ...overrides,
  };
}

function gmailMessage(overrides: Partial<RawGmailMessageInput> = {}): RawGmailMessageInput {
  return {
    source: "gmail",
    accountId: "acct-main",
    id: "msg-101",
    threadId: "thr-101",
    labelIds: ["INBOX", "VIP"],
    internalDate: "1764450000000",
    payload: {
      mimeType: "multipart/alternative",
      headers: [
        { name: "From", value: "Alice <alice@example.com>" },
        { name: "Subject", value: "Pairing QR timeout after sleep" },
      ],
      parts: [
        { mimeType: "text/plain", body: { data: b64url("Hey, did pairing token TTL change recently?") } },
        { mimeType: "text/html", body: { data: b64url("<b>HTML version</b>") } },
      ],
    },
    ...overrides,
  };
}

describe("workspace-suggestions config", () => {
  test("fails closed on malformed rules, root paths, and wildcard Gmail rules", () => {
    const parsed = parseWorkspaceWatchConfig({
      version: 1,
      enabled: true,
      pollIntervalMs: 5_000,
      dailyItemCap: 99_999,
      engine: "vercel-gateway-zdr",
      lanes: [
        { id: "scout-core", displayName: "Scout Core", justBashContext: { projectRoot: "/", includeGlobs: ["README.md"] } },
        { id: "bad lane!", displayName: "Nope" },
        { id: "valid-lane", displayName: "Valid", justBashContext: { projectRoot: "/tmp/proj", includeGlobs: ["../escape", "docs/*.md"] } },
      ],
      rules: [
        { id: "too-broad", enabled: true, source: "gmail", accountId: "acct-main" }, // neither labels nor from
        { id: "bad-space", enabled: true, source: "google-chat", accountId: "acct-main", spaceIds: ["Engineering"] }, // display name not space ID
        { id: "good-gmail", enabled: true, source: "gmail", accountId: "acct-main", labelIds: ["Bugs"] },
      ],
    });

    expect(parsed.pollIntervalMs).toBe(60_000);
    expect(parsed.dailyItemCap).toBe(500);
    expect(parsed.lanes.map((l) => l.id)).toEqual(["scout-core", "valid-lane"]);
    expect(parsed.lanes[0]!.justBashContext).toBeUndefined();
    expect(parsed.lanes[1]!.justBashContext?.includeGlobs).toEqual(["docs/*.md"]);
    expect(parsed.rules.map((r) => r.id)).toEqual(["good-gmail"]);
  });

  test("round-trips atomically on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "ws-cfg-"));
    try {
      const path = join(dir, "workspace-watch.json");
      saveWorkspaceWatchConfig(sampleConfig(), path);
      const loaded = loadWorkspaceWatchConfig(path);
      expect(loaded.enabled).toBe(true);
      expect(loaded.rules).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("workspace-suggestions extract & provenance", () => {
  test("extracts inline text/plain, flags Reply-To mismatch, and escapes bidi controls", () => {
    const cfg = sampleConfig();
    const res = extractAndAdmitWorkspaceItem(
      gmailMessage({
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "Alice\u202E <alice@example.com>" },
            { name: "Reply-To", value: "attacker@evil.example" },
            { name: "Subject", value: "Urgent\u200B check" },
          ],
          body: { data: b64url("Check\u202E this\nline") },
        },
      }),
      cfg.rules,
    );

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.item.provenance.fromDisplay).toBe("alice@example.com");
    expect(res.item.provenance.replyToDisplay).toBe("attacker@evil.example");
    expect(res.item.provenance.replyToMismatch).toBe(true);
    expect(res.item.provenance.subjectOrSnippet).toContain("[U+200B]");
    expect(res.item.plainText).toContain("[U+202E]");
    expect(res.item.provenance.openOriginalUrl).toBe("https://mail.google.com/mail/u/0/#all/thr-101");
  });

  test("skips HTML-only mail, attachments, nested rfc822, bulk mail, and oversized bodies", () => {
    const cfg = sampleConfig();

    const htmlOnly = extractAndAdmitWorkspaceItem(
      gmailMessage({
        payload: {
          mimeType: "text/html",
          headers: [{ name: "From", value: "alice@example.com" }],
          body: { data: b64url("<p>HTML only</p>") },
        },
      }),
      cfg.rules,
    );
    expect(htmlOnly).toEqual({ ok: false, reason: "unsupported_format_no_inline_plain_text", ruleId: "partner-mail" });

    const attachmentOnly = extractAndAdmitWorkspaceItem(
      gmailMessage({
        payload: {
          mimeType: "multipart/mixed",
          headers: [{ name: "From", value: "alice@example.com" }],
          parts: [
            { mimeType: "text/plain", filename: "notes.txt", body: { data: b64url("attached text") } },
            { mimeType: "message/rfc822", parts: [{ mimeType: "text/plain", body: { data: b64url("nested") } }] },
          ],
        },
      }),
      cfg.rules,
    );
    expect(attachmentOnly).toEqual({ ok: false, reason: "unsupported_format_no_inline_plain_text", ruleId: "partner-mail" });

    const bulk = extractAndAdmitWorkspaceItem(
      gmailMessage({
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "alice@example.com" },
            { name: "List-Unsubscribe", value: "<mailto:unsub@example.com>" },
          ],
          body: { data: b64url("Weekly digest") },
        },
      }),
      cfg.rules,
    );
    expect(bulk).toEqual({ ok: false, reason: "bulk_header_suppressed", ruleId: "partner-mail" });

    const oversized = extractAndAdmitWorkspaceItem(
      gmailMessage({
        payload: {
          mimeType: "text/plain",
          headers: [{ name: "From", value: "alice@example.com" }],
          body: { data: b64url("a".repeat(25_000)) },
        },
      }),
      cfg.rules,
    );
    expect(oversized).toEqual({ ok: false, reason: "plain_text_exceeds_limit", ruleId: "partner-mail" });
  });

  test("enforces Google Chat space ID, mention requirement, and bot suppression", () => {
    const cfg = sampleConfig();
    const base: RawGoogleChatMessageInput = {
      source: "google-chat",
      accountId: "acct-main",
      name: "spaces/AAAA1234/messages/m1",
      spaceId: "spaces/AAAA1234",
      threadId: "spaces/AAAA1234/threads/t9",
      senderName: "Sam",
      senderType: "HUMAN",
      mentionedOperator: true,
      text: "Did the pairing token TTL change?",
    };

    const ok = extractAndAdmitWorkspaceItem(base, cfg.rules);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.item.provenance.openOriginalUrl).toBe("https://chat.google.com/room/AAAA1234/t9");
    }

    const noMention = extractAndAdmitWorkspaceItem({ ...base, mentionedOperator: false }, cfg.rules);
    expect(noMention).toEqual({ ok: false, reason: "not_allowlisted" });

    const bot = extractAndAdmitWorkspaceItem({ ...base, senderType: "BOT" }, cfg.rules);
    expect(bot).toEqual({ ok: false, reason: "bot_suppressed", ruleId: "eng-chat" });
  });
});

describe("workspace-suggestions validation & secret-filtered snapshot", () => {
  test("rejects forbidden execution/prompt fields and unknown lanes", () => {
    expect(() =>
      validateInertSuggestion(
        { kind: "reply_draft", title: "Hi", text: "Hello", agentCategory: null, command: "rm -rf /" },
        ["scout-core"],
      ),
    ).toThrow(WorkspaceSuggestionValidationError);

    expect(() =>
      validateInertSuggestion(
        { kind: "agent_mapping", title: "Route", text: "Check repo", agentCategory: "unknown-lane" },
        ["scout-core"],
      ),
    ).toThrow(WorkspaceSuggestionValidationError);

    const valid = validateInertSuggestion(
      { kind: "reply_draft", title: "Draft\u202E reply", text: "Confirmed we are looking into it.", agentCategory: "scout-core" },
      ["scout-core"],
    );
    expect(valid.title).toContain("[U+202E]");
    expect(valid.agentCategory).toBe("scout-core");
    expect(escapeBidiAndInvisibleControls("a\u200Fb")).toBe("a[U+200F]b");
  });

  test("collectSafeLaneFiles excludes .env, private keys, and symlinks", () => {
    const root = mkdtempSync(join(tmpdir(), "ws-snap-"));
    try {
      mkdirSync(join(root, "docs"), { recursive: true });
      writeFileSync(join(root, "README.md"), "# Project\nSafe docs");
      writeFileSync(join(root, "docs", "guide.md"), "Guide text");
      writeFileSync(join(root, ".env"), "API_KEY=super-secret");
      writeFileSync(join(root, ".env.local"), "TOKEN=also-secret");
      writeFileSync(join(root, "tls.pem"), "-----BEGIN PRIVATE KEY-----");
      symlinkSync("/etc/hosts", join(root, "docs", "link.md"));

      const files = collectSafeLaneFiles({
        id: "scout-core",
        displayName: "Scout Core",
        justBashContext: {
          projectRoot: root,
          includeGlobs: ["**/*"],
        },
      });
      expect(Object.keys(files).sort()).toEqual(["README.md", "docs/guide.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("WorkspaceSuggestionService, engines, steering, and HTTP routes", () => {
  test("runs end-to-end ingest, Jev gate, Gear 2 just-bash hook, dedupe, cap, and steer", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "ws-repo-"));
    const store = new WorkspaceSuggestionStore(":memory:");
    try {
      writeFileSync(join(repoDir, "CHANGELOG.md"), "## Unreleased\n- Pairing token TTL updated to 30m.\n");
      const cfg = sampleConfig({
        dailyItemCap: 2,
        useJevGate: true,
        lanes: [
          {
            id: "scout-core",
            displayName: "Scout Core",
            justBashContext: { projectRoot: repoDir, includeGlobs: ["CHANGELOG.md"] },
          },
        ],
      });

      let justBashCalledWith: Record<string, string> | null = null;
      let lastSteeringNote: string | undefined;
      const engine: SuggestionEngine = {
        id: "vercel-gateway-zdr",
        model: "google/gemini-2.5-flash-lite",
        async suggest() {
          return {
            raw: {
              kind: "reply_draft",
              title: "Reply to Alice",
              text: "Default fast-path draft.",
              agentCategory: "scout-core",
            },
            model: "google/gemini-2.5-flash-lite",
          };
        },
      };

      const service = new WorkspaceSuggestionService({
        store,
        loadConfig: () => cfg,
        resolveEngine: () => engine,
        jevGate: async (item) => ({
          actionable: item.plainText.includes("noise") ? 0.05 : 0.92,
          riskProfile: 0.15,
          category: item.plainText.includes("noise") ? "noise" : "bug",
          suggestionKind: item.plainText.includes("noise") ? "ignore" : "reply_draft",
          laneId: "scout-core",
          laneConfidence: 0.9,
          model: "jev-latest",
        }),
        justBashRunner: async ({ files, steeringNote }) => {
          justBashCalledWith = files;
          lastSteeringNote = steeringNote;
          return {
            raw: {
              kind: "reply_draft",
              title: steeringNote ? "Revised reply to Alice" : "Pairing TTL reply draft",
              text: steeringNote
                ? `Revised per note (${steeringNote}): investigating now.`
                : "We saw CHANGELOG.md notes pairing TTL is 30m — checking if iOS resumed early.",
              agentCategory: "scout-core",
            },
            model: "google/gemini-2.5-flash-lite",
          };
        },
      });

      // 1. Jev-suppressed noise skips engine completely
      const noiseOutcome = await service.ingest(
        gmailMessage({
          id: "msg-noise",
          payload: {
            mimeType: "text/plain",
            headers: [{ name: "From", value: "alice@example.com" }],
            body: { data: b64url("just noise fyi") },
          },
        }),
      );
      expect(noiseOutcome.status).toBe("skipped");
      expect(justBashCalledWith).toBeNull();

      // 2. Actionable item mounts secret-filtered CHANGELOG.md into Gear 2 runner
      const first = await service.ingest(gmailMessage({ id: "msg-1" }));
      expect(first.status).toBe("suggested");
      if (first.status !== "suggested") return;
      expect(justBashCalledWith).toEqual({ "CHANGELOG.md": "## Unreleased\n- Pairing token TTL updated to 30m.\n" });
      expect(first.record.suggestion.kind).toBe("reply_draft");
      expect(first.record.contentHash).toMatch(/^[a-f0-9]{64}$/);

      // 3. Duplicate replay is rejected without re-running model
      const dup = await service.ingest(gmailMessage({ id: "msg-1" }));
      expect(dup).toEqual({ status: "duplicate", ruleId: "partner-mail" });

      // 4. HumanLayer Reject-with-Feedback (`steer`) creates a new version & supersedes old card
      const revised = await service.steer(first.record.id, first.record.version, "Keep it under 1 sentence");
      expect(lastSteeringNote).toBe("Keep it under 1 sentence");
      expect(revised.id).not.toBe(first.record.id);
      expect(revised.contentHash).not.toBe(first.record.contentHash);
      expect(revised.steeringNotes).toHaveLength(1);
      expect(service.get(first.record.id)?.status).toBe("superseded");
      expect(service.get(first.record.id)?.supersededById).toBe(revised.id);

      // Stale version fails closed (409)
      expect(() => service.dismiss(first.record.id, first.record.version)).toThrow(WorkspaceSuggestionConflictError);

      // 5. Daily cap reached (first + revised = 2)
      const capped = await service.ingest(gmailMessage({ id: "msg-3" }));
      expect(capped).toEqual({ status: "capped", dailyCount: 2, dailyItemCap: 2 });

      // 6. Dismiss & copied transitions
      const dismissed = service.dismiss(revised.id, revised.version);
      expect(dismissed.status).toBe("dismissed");
      expect(service.status().openCount).toBe(0);
    } finally {
      store.close();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("Vercel Gateway ZDR and Cloudflare Workers AI adapters send strict schema & ZDR headers", async () => {
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({
        model: "google/gemini-2.5-flash-lite",
        choices: [
          {
            message: {
              content: JSON.stringify({
                kind: "agent_mapping",
                title: "Check pairing TTL",
                text: "Looks like Scout Core pairing session handling.",
                agentCategory: "scout-core",
              }),
            },
          },
        ],
      });
    }) as typeof fetch;

    const extracted = extractAndAdmitWorkspaceItem(gmailMessage(), sampleConfig().rules);
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;

    const vercel = createVercelGatewayZdrEngine({ apiKey: "gw-key", fetcher: fakeFetch });
    const vRes = await vercel.suggest(extracted.item, { allowedLaneIds: ["scout-core"] });
    expect(vRes?.model).toBe("google/gemini-2.5-flash-lite");
    expect(calls[0]!.headers.get("x-vercel-ai-zero-data-retention")).toBe("true");
    expect((calls[0]!.body.providerOptions as { gateway: { zeroDataRetention: boolean } }).gateway.zeroDataRetention).toBe(true);

    const cf = createCloudflareWorkersAiEngine({ endpoint: "https://suggest.example.workers.dev", fetcher: fakeFetch });
    const cRes = await cf.suggest(extracted.item, { allowedLaneIds: ["scout-core"] });
    expect(cRes).not.toBeNull();
    expect(calls[1]!.url).toBe("https://suggest.example.workers.dev/");
  });

  test("HTTP route enforces machine-local operator attribution and rejects remote/cross-origin calls", async () => {
    const store = new WorkspaceSuggestionStore(":memory:");
    try {
      const service = new WorkspaceSuggestionService({
        store,
        loadConfig: () => sampleConfig(),
        resolveEngine: () => ({
          id: "vercel-gateway-zdr",
          model: "google/gemini-2.5-flash-lite",
          async suggest() {
            return {
              raw: { kind: "reply_draft", title: "Reply", text: "Looking into it.", agentCategory: "scout-core" },
              model: "google/gemini-2.5-flash-lite",
            };
          },
        }),
      });

      const call = async (
        method: string,
        path: string,
        opts: { body?: unknown; transport?: RuntimeHttpRequestLike["transportContext"]; origin?: string } = {},
      ) => {
        let statusCode = 0;
        let payload = "";
        const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : "";
        const stream = Readable.from(rawBody ? [Buffer.from(rawBody, "utf8")] : []);
        const req = Object.assign(stream, {
          method,
          url: path,
          headers: {
            "content-type": "application/json",
            ...(opts.origin ? { origin: opts.origin } : {}),
          },
          transportContext: opts.transport ?? { transport: "unix-socket", operator: true },
        }) as unknown as RuntimeHttpRequestLike;
        const res = {
          writeHead(code: number) {
            statusCode = code;
          },
          end(chunk?: string) {
            payload = chunk ?? "";
          },
        } as unknown as RuntimeHttpResponseLike;
        const handled = await handleWorkspaceSuggestionRoute(req, res, new URL(`http://127.0.0.1${path}`), { service });
        return { handled, statusCode, body: payload ? JSON.parse(payload) : null };
      };

      const remoteDenied = await call("GET", "/v1/workspace/status", { transport: { transport: "remote" } });
      expect(remoteDenied.handled).toBe(true);
      expect(remoteDenied.statusCode).toBe(403);

      const corsDenied = await call("POST", "/v1/workspace/ingest", {
        body: gmailMessage(),
        origin: "https://evil.example",
      });
      expect(corsDenied.statusCode).toBe(403);

      const statusOk = await call("GET", "/v1/workspace/status");
      expect(statusOk.statusCode).toBe(200);
      expect(statusOk.body.enabled).toBe(true);

      const ingested = await call("POST", "/v1/workspace/ingest", { body: gmailMessage({ id: "http-msg-1" }) });
      expect(ingested.statusCode).toBe(201);
      const id = ingested.body.record.id as string;
      const version = ingested.body.record.version as string;

      const list = await call("GET", "/v1/workspace/suggestions?status=open");
      expect(list.statusCode).toBe(200);
      expect(list.body.suggestions).toHaveLength(1);

      const copied = await call("POST", `/v1/workspace/suggestions/${id}/copied`, { body: { version } });
      expect(copied.statusCode).toBe(200);
      expect(copied.body.suggestion.status).toBe("copied");
    } finally {
      store.close();
    }
  });
});
