import { describe, expect, test } from "bun:test";

import { a2aTextFromParts, type A2APart } from "./a2a.js";
import { CHECKPOINT_SCHEMA, deriveCheckpointMissingFlags, type ScoutCheckpoint } from "./checkpoint.js";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_MAX_SERIALIZED_BYTES,
  A2UI_MIME_TYPE,
  CHECKPOINT_REVIEW_LABEL_MAX_CHARS,
  CHECKPOINT_REVIEW_SCHEMA,
  a2aCheckpointReviewParts,
  a2uiMessagesForReview,
  a2uiOffersBasicCatalog,
  a2uiReviewDataPart,
  buildCheckpointReviewModel,
  projectCheckpointReview,
  renderCheckpointReviewText,
  sanitizeCheckpointCheckLabel,
  type A2UIMessage,
  type A2UIUpdateComponentsMessage,
  type A2UIUpdateDataModelMessage,
} from "./checkpoint-review.js";

const HEAD_OID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE_OID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_OID = "cccccccccccccccccccccccccccccccccccccccc";
const BLOB_OID = "dddddddddddddddddddddddddddddddddddddddd";
const ASSET_SHA256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SURFACE_ID = "urn:uuid:11111111-2222-4333-8444-555555555555";

const BASIC_CATALOG_OFFER = {
  "1.0": {
    supportedCatalogIds: [A2UI_BASIC_CATALOG_ID],
  },
};

function makeFixtureCheckpoint(overrides: Partial<ScoutCheckpoint> = {}): ScoutCheckpoint {
  const subject: ScoutCheckpoint["subject"] = {
    vcs: "git",
    objectFormat: "sha1",
    head: HEAD_OID,
    base: BASE_OID,
    remotes: ["github.com/example/private-repo"],
    branch: "sample",
    dirty: false,
    ...(overrides.subject ?? {}),
  };
  const checks: ScoutCheckpoint["checks"] = overrides.checks ?? [
    {
      command: "bun test",
      cwd: "packages/secret-subdir",
      exitCode: 0,
      revision: subject.head,
      evidence: "observed",
      durationMs: 420,
    },
    {
      command: "bun run typecheck",
      cwd: "packages/secret-subdir",
      exitCode: 1,
      revision: subject.head,
      evidence: "observed",
      durationMs: 910,
    },
  ];
  const missing = overrides.missing ?? deriveCheckpointMissingFlags(subject, checks);
  return {
    schema: CHECKPOINT_SCHEMA,
    createdAt: 1764790000000,
    subject,
    checks,
    assets: overrides.assets ?? [
      {
        path: "docs/internal/screenshot-asset.png",
        sha256: ASSET_SHA256,
        mediaType: "image/png",
        byteSize: 2048,
        gitBlob: BLOB_OID,
      },
    ],
    source: overrides.source !== undefined
      ? overrides.source
      : {
          kind: "session",
          harness: "codex",
          nativeSessionId: "ses-private-999",
          model: "internal-model-id",
        },
    note: overrides.note !== undefined ? overrides.note : "UNAPPROVED AGENT NOTE DO NOT LEAK",
    missing,
  };
}

function resolveJsonPointer(root: unknown, pointer: string): unknown {
  if (!pointer.startsWith("/")) return undefined;
  const parts = pointer.slice(1).split("/");
  let current: unknown = root;
  for (const part of parts) {
    if (Array.isArray(current)) {
      const idx = Number(part);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else if (current && typeof current === "object") {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

function assertValidA2UIGraph(messages: A2UIMessage[], text: string): void {
  expect(messages).toHaveLength(3);
  expect(messages[0]).toEqual({
    version: "1.0",
    createSurface: { surfaceId: SURFACE_ID, catalogId: A2UI_BASIC_CATALOG_ID },
  });
  const { updateComponents } = messages[1] as A2UIUpdateComponentsMessage;
  const { updateDataModel } = messages[2] as A2UIUpdateDataModelMessage;
  expect(messages[1]).toEqual({
    version: "1.0", updateComponents: { surfaceId: SURFACE_ID, components: updateComponents.components },
  });
  expect(messages[2]).toEqual({
    version: "1.0", updateDataModel: { surfaceId: SURFACE_ID, path: "/", value: { lines: updateDataModel.value.lines } },
  });

  // Walk the actual child references from root. A second visit, dangling
  // reference or orphan fails, even if its text happens to appear elsewhere.
  const remaining = new Map(updateComponents.components.map((c) => [c.id, c]));
  expect(remaining.size).toBe(updateComponents.components.length);
  expect(remaining.get("root")?.component).toBe("Card");
  expect(remaining.get("tabs")?.component).toBe("Tabs");
  const paths: string[] = [];
  const visit = (id: string) => {
    const node = remaining.get(id);
    if (!node) throw new Error(`Missing or repeated component: ${id}`);
    remaining.delete(id);
    // Closed shapes exclude actions, callbacks, controls and alternate catalogs.
    switch (node.component) {
      case "Card":
        expect(node).toEqual({ id: "root", component: "Card", child: "layout" });
        visit(node.child);
        break;
      case "Column":
        expect(node).toEqual({ id, component: "Column", children: node.children });
        expect(node.children.length).toBeGreaterThan(0);
        node.children.forEach(visit);
        break;
      case "Tabs":
        expect(node).toEqual({
          id: "tabs", component: "Tabs",
          tabs: [{ title: "Checks", child: "checks-column" }, { title: "Revision", child: "revision-column" }],
        });
        node.tabs.forEach((tab) => visit(tab.child));
        break;
      case "Text":
        expect(node).toEqual({ id, component: "Text", text: { "@path": node.text["@path"] } });
        paths.push(node.text["@path"]);
        break;
      default:
        throw new Error("Unexpected component");
    }
  };
  visit("root");
  expect(remaining.size).toBe(0);
  const { lines } = updateDataModel.value;
  expect(paths).toEqual([
    "/lines/summary",
    ...lines.checks.map((_, i) => `/lines/checks/${i}`),
    ...lines.revision.map((_, i) => `/lines/revision/${i}`),
  ]);
  expect(paths.map((path) => resolveJsonPointer(updateDataModel.value, path))).toEqual(text.split("\n"));
}

describe("checkpoint review projection", () => {
  test("keeps head revision and check statuses identical across text, model, A2UI data model, and A2A parts", () => {
    const projected = projectCheckpointReview(makeFixtureCheckpoint(), {
      id: "sample-review",
      outcome: "completed",
    });
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    const { model, text } = projected;
    expect(model.schema).toBe(CHECKPOINT_REVIEW_SCHEMA);
    expect(model.review).toEqual({ id: "sample-review", outcome: "completed" });
    expect(model.revision).toEqual({
      head: HEAD_OID,
      base: BASE_OID,
      branch: "sample",
      dirty: false,
    });
    expect(model.counts).toEqual({ total: 2, passed: 1, failed: 1 });
    expect(model.checks).toEqual([
      { label: "bun test", status: "passed", exitCode: 0, atHead: true },
      { label: "bun run typecheck", status: "failed", exitCode: 1, atHead: true },
    ]);
    expect(model.missing).toEqual([]);

    expect(text).toBe(renderCheckpointReviewText(model));
    expect(text).toContain("Review sample-review: completed.");
    expect(text).toContain("1 of 2 checks passed.");
    expect(text).toContain("- passed: bun test");
    expect(text).toContain("- failed (exit 1): bun run typecheck");
    expect(text).toContain(`Revision ${HEAD_OID} (base ${BASE_OID}, branch sample, clean).`);

    const messages = a2uiMessagesForReview(model, SURFACE_ID);
    expect(messages).not.toBeNull();
    if (!messages) return;

    assertValidA2UIGraph(messages, text);

    const dataPart = a2uiReviewDataPart(messages);
    expect(dataPart.metadata).toEqual({ mimeType: A2UI_MIME_TYPE });
    expect(dataPart.data).toEqual(messages);

    const parts: A2APart[] = a2aCheckpointReviewParts(text, model, BASIC_CATALOG_OFFER, SURFACE_ID);
    expect(parts).toHaveLength(2);
    expect(a2aTextFromParts(parts)).toBe(text);
    expect(parts[1]).toEqual(dataPart);

    // Same head revision and check statuses appear in A2UI data model and A2A data part.
    const dataMsg = (parts[1] as { data: A2UIMessage[] }).data[2] as A2UIUpdateDataModelMessage;
    expect(dataMsg.updateDataModel.value.lines.checks).toEqual(model.lines.checks);
    expect(dataMsg.updateDataModel.value.lines.revision).toEqual(model.lines.revision);
    expect(dataMsg.updateDataModel.value.lines.revision[0]).toContain(HEAD_OID);
  });

  test("keeps review outcome independent of check exit codes", () => {
    const allPassFailedReview = projectCheckpointReview(
      makeFixtureCheckpoint({
        checks: [
          { command: "bun test", cwd: ".", exitCode: 0, revision: HEAD_OID, evidence: "observed", durationMs: 10 },
          { command: "bun run check", cwd: ".", exitCode: 0, revision: HEAD_OID, evidence: "observed", durationMs: 20 },
        ],
      }),
      { id: "rev-fail", outcome: "failed" },
    );
    expect(allPassFailedReview.ok).toBe(true);
    if (!allPassFailedReview.ok) return;
    expect(allPassFailedReview.model.review.outcome).toBe("failed");
    expect(allPassFailedReview.model.counts).toEqual({ total: 2, passed: 2, failed: 0 });
    expect(allPassFailedReview.text).toContain("Review rev-fail: failed. 2 of 2 checks passed.");

    const allFailCompletedReview = projectCheckpointReview(
      makeFixtureCheckpoint({
        checks: [
          { command: "bun test", cwd: ".", exitCode: 1, revision: HEAD_OID, evidence: "observed", durationMs: 10 },
          { command: "bun run check", cwd: ".", exitCode: 2, revision: HEAD_OID, evidence: "observed", durationMs: 20 },
        ],
      }),
      { id: "rev-complete", outcome: "completed" },
    );
    expect(allFailCompletedReview.ok).toBe(true);
    if (!allFailCompletedReview.ok) return;
    expect(allFailCompletedReview.model.review.outcome).toBe("completed");
    expect(allFailCompletedReview.model.counts).toEqual({ total: 2, passed: 0, failed: 2 });
    expect(allFailCompletedReview.text).toContain("Review rev-complete: completed. 0 of 2 checks passed.");
  });

  test("gates A2UI Basic Catalog strictly on version 1.0 and exact catalog URI", () => {
    expect(a2uiOffersBasicCatalog(BASIC_CATALOG_OFFER)).toBe(true);
    expect(
      a2uiOffersBasicCatalog({
        "1.0": { supportedCatalogIds: ["https://example.com/custom.json", A2UI_BASIC_CATALOG_ID] },
      }),
    ).toBe(true);

    const projected = projectCheckpointReview(makeFixtureCheckpoint(), {
      id: "sample-review",
      outcome: "completed",
    });
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;
    const { model, text } = projected;
    for (const invalidOffer of [
      undefined,
      null,
      true,
      42,
      "1.0",
      [],
      {},
      { "0.9": { supportedCatalogIds: [A2UI_BASIC_CATALOG_ID] } },
      { "1.0": null },
      { "1.0": { supportedCatalogIds: A2UI_BASIC_CATALOG_ID } },
      { "1.0": { supportedCatalogIds: [] } },
      { "1.0": { supportedCatalogIds: ["https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json"] } },
      { "1.0": { supportedCatalogIds: [A2UI_BASIC_CATALOG_ID, 1] } },
      { "1.0": { supportedCatalogIds: Array(1).concat(A2UI_BASIC_CATALOG_ID) } },
      Object.create(BASIC_CATALOG_OFFER),
      { "1.0": Object.create(BASIC_CATALOG_OFFER["1.0"]) },
    ]) {
      expect(a2uiOffersBasicCatalog(invalidOffer)).toBe(false);
      expect(a2aCheckpointReviewParts(text, model, invalidOffer, SURFACE_ID)).toEqual([{ text }]);
    }
    // Never attach UI for a different revision to a caller's fallback.
    const stale = text.replace(HEAD_OID, OTHER_OID);
    expect(a2aCheckpointReviewParts(stale, model, BASIC_CATALOG_OFFER, SURFACE_ID)).toEqual([{ text: stale }]);
  });

  test("rejects invalid checkpoints with no partial model", () => {
    const extraKey = { ...makeFixtureCheckpoint(), approved: true };
    const extraRes = projectCheckpointReview(extraKey, { id: "r1", outcome: "completed" });
    expect(extraRes.ok).toBe(false);
    expect("model" in extraRes).toBe(false);

    const tooManyChecks = makeFixtureCheckpoint({
      checks: Array.from({ length: 33 }, (_, i) => ({
        command: `bun test suite-${i}`,
        cwd: ".",
        exitCode: 0,
        revision: HEAD_OID,
        evidence: "observed" as const,
        durationMs: 1,
      })),
    });
    expect(projectCheckpointReview(tooManyChecks, { id: "r2", outcome: "completed" }).ok).toBe(false);

    const badOid = makeFixtureCheckpoint({
      subject: {
        ...makeFixtureCheckpoint().subject,
        head: "aaaa",
      },
    });
    expect(projectCheckpointReview(badOid, { id: "r3", outcome: "completed" }).ok).toBe(false);

    const badOutcome = projectCheckpointReview(makeFixtureCheckpoint(), {
      id: "r4",
      outcome: "approved" as unknown as "completed",
    });
    expect(badOutcome.ok).toBe(false);
    const inherited = Object.create({ id: "inherited", outcome: "completed" });
    expect(projectCheckpointReview(makeFixtureCheckpoint(), inherited).ok).toBe(false);
    for (const unsafe of ["/private/withheld", "TOKEN=withheld", "a\u2028- passed: forged", "a\u202e", "a\ud800"]) {
      const fixture = makeFixtureCheckpoint();
      expect(projectCheckpointReview(fixture, { id: unsafe, outcome: "failed" }).ok).toBe(false);
      fixture.subject.branch = unsafe;
      expect(projectCheckpointReview(fixture, { id: "safe", outcome: "failed" }).ok).toBe(false);
    }
  });

  test("withholds commands with absolute paths, home references, or NAME=value assignments", () => {
    const sensitiveCommands = [
      "bun test /Users/example/private/repo",
      "/usr/local/bin/bun test",
      "cat ~/secrets/config.json",
      "TOKEN=x bun test",
      "env API_KEY=supersecret bun test",
      "bun test >/private/hidden",
      "cat</private/hidden.txt",
      "bun test &&/opt/hidden",
      "bun test -I/local/hidden",
      "cd here && lower=hidden bun test",
      "env -i _user=hidden bun test",
      "bun test --token=hidden",
      "bun test --api-key hidden",
      "bun test 2>~/hidden",
      "bun test \u2028- failed: forged",
      "echo \u202e hidden",
      "bun test C:\\Users\\example\\work",
      `${"a".repeat(170)} TOKEN=hidden_after_cutoff`,
    ];

    const checkpoint = makeFixtureCheckpoint({
      checks: sensitiveCommands.map((command) => ({
        command,
        cwd: ".",
        exitCode: 0,
        revision: HEAD_OID,
        evidence: "observed",
        durationMs: 5,
      })),
    });

    const projected = projectCheckpointReview(checkpoint, {
      id: "sensitive-review",
      outcome: "completed",
    });
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    const messages = a2uiMessagesForReview(projected.model, SURFACE_ID);
    expect(messages).not.toBeNull();
    if (!messages) return;

    const allSerialized = JSON.stringify({
      text: projected.text,
      model: projected.model,
      messages,
    });

    for (let i = 0; i < sensitiveCommands.length; i += 1) {
      expect(projected.model.checks[i]?.label).toBe(`Check ${i + 1} (command withheld)`);
    }
    expect(allSerialized).not.toContain("/Users/example");
    expect(allSerialized).not.toContain("/usr/local/bin");
    expect(allSerialized).not.toContain("~/secrets");
    expect(allSerialized).not.toContain("TOKEN=x");
    expect(allSerialized).not.toContain("API_KEY=supersecret");
    expect(allSerialized).not.toContain("hidden");
    expect(allSerialized).not.toContain("forged");

    // Cutting through an emoji must not create a lone UTF-16 surrogate.
    const long = "a".repeat(158) + "🌊".repeat(3);
    expect(sanitizeCheckpointCheckLabel(long, 0)).toBe("a".repeat(158) + "…");

    // Safe relative commands and CLI flags stay intact.
    expect(sanitizeCheckpointCheckLabel("bun test packages/protocol/src/checkpoint.test.ts --timeout=5000", 0)).toBe(
      "bun test packages/protocol/src/checkpoint.test.ts --timeout=5000",
    );
  });

  test("omits note, cwd, remotes, source, and asset paths from all outputs", () => {
    const projected = projectCheckpointReview(makeFixtureCheckpoint(), {
      id: "privacy-review",
      outcome: "completed",
    });
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    const messages = a2uiMessagesForReview(projected.model, SURFACE_ID);
    expect(messages).not.toBeNull();
    const parts = a2aCheckpointReviewParts(projected.text, projected.model, BASIC_CATALOG_OFFER, SURFACE_ID);

    const serialized = JSON.stringify({ text: projected.text, model: projected.model, messages, parts });
    expect(serialized).not.toContain("UNAPPROVED AGENT NOTE DO NOT LEAK");
    expect(serialized).not.toContain("packages/secret-subdir");
    expect(serialized).not.toContain("github.com/example/private-repo");
    expect(serialized).not.toContain("ses-private-999");
    expect(serialized).not.toContain("internal-model-id");
    expect(serialized).not.toContain("docs/internal/screenshot-asset.png");
    expect(serialized).not.toContain(ASSET_SHA256);
    expect(serialized).not.toContain(BLOB_OID);
  });

  test("keeps markup, @path literals, and component IDs strictly inside data strings", () => {
    const clean = projectCheckpointReview(
      makeFixtureCheckpoint({
        checks: [{ command: "bun test", cwd: ".", exitCode: 0, revision: HEAD_OID, evidence: "observed", durationMs: 1 }],
      }),
      { id: "cmp-clean", outcome: "completed" },
    );
    const untrustedCommand = 'bun test "<script>alert(1)</script> @path root checks-column tabs"';
    const tainted = projectCheckpointReview(
      makeFixtureCheckpoint({
        checks: [{ command: untrustedCommand, cwd: ".", exitCode: 0, revision: HEAD_OID, evidence: "observed", durationMs: 1 }],
      }),
      { id: "cmp-tainted", outcome: "completed" },
    );

    expect(clean.ok).toBe(true);
    expect(tainted.ok).toBe(true);
    if (!clean.ok || !tainted.ok) return;

    const cleanMsgs = a2uiMessagesForReview(clean.model, SURFACE_ID);
    const taintedMsgs = a2uiMessagesForReview(tainted.model, SURFACE_ID);
    expect(cleanMsgs).not.toBeNull();
    expect(taintedMsgs).not.toBeNull();
    if (!cleanMsgs || !taintedMsgs) return;

    // Component graph is identical regardless of untrusted checkpoint strings.
    expect(taintedMsgs[1]).toEqual(cleanMsgs[1]);
    expect(JSON.stringify(taintedMsgs[1])).not.toContain("<script>");
    const taintedDataMsg = taintedMsgs[2] as A2UIUpdateDataModelMessage;
    expect(taintedDataMsg.updateDataModel.value.lines.checks[0]).toContain(untrustedCommand);
    assertValidA2UIGraph(taintedMsgs, tainted.text);
  });

  test("a partial model never invents display lines or bypasses the check limit", () => {
    const result = projectCheckpointReview(makeFixtureCheckpoint(), { id: "partial", outcome: "completed" });
    if (!result.ok) throw new Error("Expected a valid checkpoint");
    const { model, text } = result;
    for (const patch of [
      { checks: [] }, { revision: [] }, { checks: Array(33).fill("extra") },
      { checks: undefined }, { summary: undefined }, { revision: [{ "@path": "/other" }] },
    ]) {
      const partial = { ...model, lines: { ...model.lines, ...patch } } as typeof model;
      expect(a2uiMessagesForReview(partial, SURFACE_ID)).toBeNull();
      expect(a2aCheckpointReviewParts(text, partial, BASIC_CATALOG_OFFER, SURFACE_ID)).toEqual([{ text }]);
    }
  });

  test("cuts 32 long commands to 160 chars and returns null when over the 32 KiB or 32-check budget", () => {
    const longChecks = Array.from({ length: 32 }, (_, i) => ({
      command: `bun test suite-${i} ${"x".repeat(300)}`,
      cwd: ".",
      exitCode: i % 2,
      revision: HEAD_OID,
      evidence: "observed" as const,
      durationMs: 10,
    }));
    const projected = projectCheckpointReview(makeFixtureCheckpoint({ checks: longChecks }), {
      id: "budget-32",
      outcome: "completed",
    });
    expect(projected.ok).toBe(true);
    if (!projected.ok) return;

    for (const check of projected.model.checks) {
      expect(check.label.length).toBeLessThanOrEqual(CHECKPOINT_REVIEW_LABEL_MAX_CHARS);
      expect(check.label.endsWith("…")).toBe(true);
    }

    const fitMessages = a2uiMessagesForReview(projected.model, SURFACE_ID);
    expect(fitMessages).not.toBeNull();
    if (fitMessages) {
      assertValidA2UIGraph(fitMessages, projected.text);
      expect(new TextEncoder().encode(JSON.stringify(fitMessages)).byteLength).toBeLessThanOrEqual(
        A2UI_MAX_SERIALIZED_BYTES,
      );
    }

    // Over 32 KiB serialized budget returns null while text stays intact.
    const oversizedModel = {
      ...projected.model,
      lines: {
        ...projected.model.lines,
        // The limit is bytes of serialized JSON, not the JS string length.
        checks: projected.model.lines.checks.map((line) => `${line} ${"界".repeat(350)}`),
      },
    };
    expect(a2uiMessagesForReview(oversizedModel, SURFACE_ID)).toBeNull();
    const oversizedText = renderCheckpointReviewText(oversizedModel);
    const fallbackParts = a2aCheckpointReviewParts(
      oversizedText,
      oversizedModel,
      BASIC_CATALOG_OFFER,
      SURFACE_ID,
    );
    expect(fallbackParts).toEqual([{ text: oversizedText }]);
    expect(a2uiMessagesForReview(projected.model, "")).toBeNull();
    expect(a2uiMessagesForReview(projected.model, "bad\nvalue")).toBeNull();

    // Over 32 checks also returns null.
    const overCheckModel = {
      ...projected.model,
      checks: [...projected.model.checks, projected.model.checks[0]!],
    };
    expect(a2uiMessagesForReview(overCheckModel, SURFACE_ID)).toBeNull();
  });

  test("reports unbound (null) and differing check revisions accurately in model and text", () => {
    const unboundCheckpoint = makeFixtureCheckpoint({
      checks: [
        {
          command: "bun test",
          cwd: ".",
          exitCode: 0,
          revision: null,
          evidence: "observed",
          durationMs: 15,
        },
      ],
      missing: ["check_unbound"],
    });
    const unboundProjected = projectCheckpointReview(unboundCheckpoint, {
      id: "unbound-review",
      outcome: "completed",
    });
    expect(unboundProjected.ok).toBe(true);
    if (!unboundProjected.ok) return;
    expect(unboundProjected.model.checks[0]?.atHead).toBeNull();
    expect(unboundProjected.text).toContain("- passed (revision unrecorded): bun test");
    expect(unboundProjected.text).toContain("Missing: check_unbound.");

    // Mismatched check revision fails strict validateCheckpoint via projectCheckpointReview,
    // while buildCheckpointReviewModel explicitly represents atHead: false when evaluated directly.
    const mismatchedCheckpoint = makeFixtureCheckpoint({
      checks: [
        {
          command: "bun run lint",
          cwd: ".",
          exitCode: 1,
          revision: OTHER_OID,
          evidence: "observed",
          durationMs: 25,
        },
      ],
      missing: [],
    });
    expect(projectCheckpointReview(mismatchedCheckpoint, { id: "mismatch", outcome: "completed" }).ok).toBe(false);

    const mismatchedModel = buildCheckpointReviewModel(mismatchedCheckpoint, {
      id: "mismatch",
      outcome: "completed",
    });
    expect(mismatchedModel.checks[0]?.atHead).toBe(false);
    const mismatchedText = renderCheckpointReviewText(mismatchedModel);
    expect(mismatchedText).toContain("- failed (exit 1, not at HEAD): bun run lint");
  });
});
