import { describe, expect, test } from "bun:test";
import {
  extractScoutSearchFilters,
  matchAndScoreSearchCandidate,
  normalizeScoutSearchScopes,
  normalizeScoutSearchTerms,
  parseScoutSearchSinceMs,
  sanitizeAssistantProfileUpdate,
  sanitizeObservedClient,
  sortScoutSearchResults,
  type ScoutSearchResultItem,
} from "./search.js";

describe("Scout unified search contract", () => {
  test("normalizes forgiving singular, plural, array, and all scopes", () => {
    expect(normalizeScoutSearchScopes(undefined)).toEqual(["agents", "hosts"]);
    expect(normalizeScoutSearchScopes("agent")).toEqual(["agents"]);
    expect(normalizeScoutSearchScopes(["peer", "machine", "rooms"])).toEqual(["agents", "hosts", "rooms"]);
    expect(normalizeScoutSearchScopes("all")).toEqual(["agents", "sessions", "hosts", "rooms"]);
  });

  test("normalizes string and array queries into deduplicated lowercase terms", () => {
    expect(normalizeScoutSearchTerms("@Sparky  muse  research")).toEqual(["sparky", "muse", "research"]);
    expect(normalizeScoutSearchTerms(["@muse", "personal research", "muse"])).toEqual(["muse", "personal", "research"]);
  });

  test("finds a nicknamed assistant by self-declared product, summary, and tags", () => {
    const filters = extractScoutSearchFilters({});
    const terms = normalizeScoutSearchTerms(["muse", "research"]);
    const hit = matchAndScoreSearchCandidate({
      id: "sparky",
      handle: "sparky",
      displayName: "Sparky",
      state: "active",
      transport: "mcp",
      client: { name: "scout-remote", version: "0.10.1" },
      profile: {
        product: "muse",
        summary: "Personal research and mobile companion",
        tags: ["personal", "mobile"],
        wake: "poll",
        capabilities: ["web_read"],
      },
    }, terms, filters);

    expect(hit.matched).toBe(true);
    expect(hit.matchedOn).toContain("profile.product");
    expect(hit.matchedOn).toContain("profile.summary");
    expect(hit.score).toBeGreaterThan(100);
  });

  test("supports both flat top-level and nested structured filters", () => {
    const flat = extractScoutSearchFilters({ product: "muse", wake: "poll", tags: ["personal"] });
    const nested = extractScoutSearchFilters({ filters: { product: "muse", wake: "poll", tags: ["personal"] } });
    expect(flat).toEqual(nested);

    const matching = matchAndScoreSearchCandidate({
      handle: "sparky",
      state: "active",
      profile: { product: "muse", wake: "poll", tags: ["personal", "ios"] },
    }, [], flat);
    expect(matching.matched).toBe(true);

    const wrongWake = matchAndScoreSearchCandidate({
      handle: "sparky",
      state: "active",
      profile: { product: "muse", wake: "interactive_only", tags: ["personal"] },
    }, [], flat);
    expect(wrongWake.matched).toBe(false);
  });

  test("sanitizes purely opt-in assistant self-declaration and rejects reserved products", () => {
    const now = 1_700_000_000_000;
    const valid = sanitizeAssistantProfileUpdate(undefined, {
      product: "Muse",
      summary: "Personal research\nassistant",
      tags: ["Personal", "Mobile", "personal", "scout-assist"],
      capabilities: ["X_Read", "Browser"],
      wake: "poll",
    }, now);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.changed).toBe(true);
      expect(valid.profile).toEqual({
        product: "muse",
        summary: "Personal research assistant",
        tags: ["personal", "mobile"],
        capabilities: ["x_read", "browser"],
        wake: "poll",
        updatedAt: now,
      });
    }

    const reserved = sanitizeAssistantProfileUpdate(undefined, { product: "scout-assist" }, now);
    expect(reserved.ok).toBe(false);

    const badWake = sanitizeAssistantProfileUpdate(undefined, { wake: "magic" }, now);
    expect(badWake.ok).toBe(false);

    const cleared = sanitizeAssistantProfileUpdate(valid.ok ? valid.profile : undefined, { clearProfile: true }, now + 1);
    expect(cleared).toEqual({ ok: true, changed: true, profile: undefined });
  });

  test("sanitizes observed MCP clientInfo and sorts results deterministically", () => {
    expect(sanitizeObservedClient({ name: "scout-remote", version: "0.10.1" })).toEqual({
      name: "scout-remote",
      version: "0.10.1",
    });
    expect(sanitizeObservedClient({ name: "   " })).toBeUndefined();

    const items: ScoutSearchResultItem[] = [
      { kind: "agent", id: "b", source: "hosted", address: "cloud:b", displayName: "B", state: "idle", matchedOn: ["handle"], score: 60, lastSeenAt: "2026-12-20T10:00:00.000Z" },
      { kind: "agent", id: "a", source: "hosted", address: "cloud:a", displayName: "A", state: "active", matchedOn: ["profile.product"], score: 105, lastSeenAt: "2026-12-20T09:00:00.000Z" },
      { kind: "agent", id: "c", source: "hosted", address: "cloud:c", displayName: "C", state: "active", matchedOn: ["handle"], score: 60, lastSeenAt: "2026-12-20T11:00:00.000Z" },
    ];
    expect(sortScoutSearchResults(items).map((i) => i.id)).toEqual(["a", "c", "b"]);
  });

  test("applies since recency filters with relative windows and ISO timestamps", () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    expect(parseScoutSearchSinceMs("30m", now)).toBe(now - 30 * 60_000);
    expect(parseScoutSearchSinceMs("2h", now)).toBe(now - 2 * 3_600_000);
    expect(parseScoutSearchSinceMs("7d", now)).toBe(now - 7 * 86_400_000);
    expect(parseScoutSearchSinceMs("2026-12-20T10:00:00.000Z", now)).toBe(Date.parse("2026-12-20T10:00:00.000Z"));
    expect(parseScoutSearchSinceMs("not-a-date", now)).toBeUndefined();

    const filters = extractScoutSearchFilters({ since: "2h" });
    const fresh = matchAndScoreSearchCandidate({
      handle: "recent-bot",
      state: "active",
      lastSeenAt: "2026-12-20T11:30:00.000Z",
    }, [], filters, now);
    expect(fresh.matched).toBe(true);
    expect(fresh.matchedOn).toContain("since");

    const stale = matchAndScoreSearchCandidate({
      handle: "old-bot",
      state: "idle",
      lastSeenAt: "2026-12-20T08:00:00.000Z",
    }, [], filters, now);
    expect(stale.matched).toBe(false);

    const missingTimestamp = matchAndScoreSearchCandidate({
      handle: "no-ts",
      state: "active",
    }, [], filters, now);
    expect(missingTimestamp.matched).toBe(false);
  });

  test("attributes filters.product matchedOn accurately and tolerates punctuation variants", () => {
    const byClient = matchAndScoreSearchCandidate({
      handle: "helper",
      state: "active",
      client: { name: "muse-bridge", version: "1.0" },
      profile: { product: "chatgpt" },
    }, [], extractScoutSearchFilters({ product: "muse" }));
    expect(byClient.matched).toBe(true);
    expect(byClient.matchedOn).toContain("client.name");
    expect(byClient.matchedOn).not.toContain("profile.product");

    const punctuation = matchAndScoreSearchCandidate({
      handle: "grok-bot",
      state: "active",
      profile: { product: "grok-bot", capabilities: ["web_read"] },
    }, normalizeScoutSearchTerms(["grokbot", "webread"]), extractScoutSearchFilters({}));
    expect(punctuation.matched).toBe(true);
    expect(punctuation.matchedOn).toContain("handle");
    expect(punctuation.matchedOn).toContain("profile.product");
    expect(punctuation.matchedOn).toContain("profile.capabilities");
  });

  test("accepts nested profile objects, profile null clear, and single-call replacement", () => {
    const now = 1_700_000_000_000;
    const nested = sanitizeAssistantProfileUpdate(undefined, {
      profile: {
        product: "Dot",
        summary: "Living intelligence",
        tags: ["personal"],
        wake: "webhook",
      },
    }, now);
    expect(nested.ok).toBe(true);
    if (nested.ok) {
      expect(nested.profile).toEqual({
        product: "dot",
        summary: "Living intelligence",
        tags: ["personal"],
        wake: "webhook",
        updatedAt: now,
      });
    }

    const replaced = sanitizeAssistantProfileUpdate(nested.ok ? nested.profile : undefined, {
      clearProfile: true,
      product: "muse",
    }, now + 1);
    expect(replaced).toEqual({
      ok: true,
      changed: true,
      profile: { product: "muse", updatedAt: now + 1 },
    });

    const clearedByNull = sanitizeAssistantProfileUpdate(
      replaced.ok ? replaced.profile : undefined,
      { profile: null },
      now + 2,
    );
    expect(clearedByNull).toEqual({ ok: true, changed: true, profile: undefined });

    const invalidProfile = sanitizeAssistantProfileUpdate(undefined, { profile: "bad" }, now + 3);
    expect(invalidProfile.ok).toBe(false);
  });
});
