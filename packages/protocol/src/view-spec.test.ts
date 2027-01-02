import { describe, expect, test } from "bun:test";
import {
  a2uiMessagesForView,
  defaultScoutViewTitle,
  formatScoutViewMarkdown,
  resolveScoutViewPresetBlocks,
  SCOUT_VIEW_SCHEMA,
  type ScoutViewPayload,
} from "./view-spec.js";

describe("scout.view/v1 protocol contract", () => {
  test("resolves preset blocks with targeted overrides", () => {
    const board = resolveScoutViewPresetBlocks("board", { filter: "blocked", limit: 8 });
    expect(board).toEqual([{ type: "board-list", filter: "blocked", limit: 8 }]);

    const overview = resolveScoutViewPresetBlocks("overview", { host: "mini" });
    expect(overview.map((b) => b.type)).toEqual([
      "attention-strip",
      "decision-card",
      "asks-list",
      "board-list",
      "session-list",
    ]);
    expect(overview[4]?.host).toBe("mini");
  });

  test("formats bounded markdown and valid A2UI Basic Catalog messages", () => {
    const payload: ScoutViewPayload = {
      schema: SCOUT_VIEW_SCHEMA,
      preset: "overview",
      title: defaultScoutViewTitle("overview"),
      layout: "split",
      generatedAt: 1700000000000,
      blocks: [
        { id: "b0", type: "attention-strip", title: "Attention", summary: "1 blocked · 2 working · 1 decision", data: {} },
        { id: "b1", type: "board-list", title: "Board", summary: "- Fix Codex board view (ready)", data: {} },
      ],
    };

    const md = formatScoutViewMarkdown(payload);
    expect(md).toContain("# Scout overview");
    expect(md).toContain("## Board");
    expect(md).toContain("- Fix Codex board view (ready)");

    const a2ui = a2uiMessagesForView(payload, "urn:uuid:test-view");
    expect(a2ui).not.toBeNull();
    expect(a2ui).toHaveLength(3);
    expect(a2ui![0]).toMatchObject({ version: "1.0", createSurface: { surfaceId: "urn:uuid:test-view" } });
    expect(a2ui![2]).toMatchObject({
      updateDataModel: {
        surfaceId: "urn:uuid:test-view",
        value: { title: "Scout overview", blocks: { b0: { title: "Attention" }, b1: { title: "Board" } } },
      },
    });
  });
});
