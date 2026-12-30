import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { openCardPage } from "./test-helpers/card-page.ts";
import { agentLabel, firstText, plainText, surfaceOf, unmarked } from "./control-plane-view.ts";

test("the panel opens direct messages for the sender and keeps decisions in the operator inbox", async () => {
  const origin = "http://127.0.0.1:24410";
  const card = await openCardPage("artifacts.html", {
    name: "Codex", manualTimers: true,
    callTool: ({ name }) => ({ structuredContent: name === "scout_rooms_snapshot"
      ? { senderId: "builder", messages: [] } : name === "scout_work_open" ? { opened: true } : { decisions: [] } }),
  });
  try {
    for (const [initialTab, page] of [["rooms", "/messages/agent/builder"], ["decisions", "/inbox"]]) {
      await card.result({ structuredContent: { initialTab, generatedAt: Date.now() }, _meta: { "openscout/web": origin } });
      const go = "open:" + origin + page;
      expect(card.html()).toContain(`data-go="${go}"`);
      await card.fire("click", { closest: (selector: string) => selector === "button[data-go]" ? { dataset: { go } } : null });
      expect(card.calls.at(-1)).toEqual({ name: "scout_work_open", arguments: { origin, page } });
    }
  } finally { card.close(); }
});

describe("surfaceOf", () => {
  test("a fullscreen host gets a pane, and a wide one a full page", () => {
    expect(surfaceOf({ displayMode: "fullscreen", width: 400, height: 760 })).toBe("pane");
    expect(surfaceOf({ displayMode: "fullscreen", width: 1040, height: 720 })).toBe("wide");
  });

  test("a tall frame that does not follow the content is a pane even when the host does not say so", () => {
    expect(surfaceOf({ width: 400, height: 760 })).toBe("pane");
    expect(surfaceOf({ displayMode: "inline", width: 400, height: 760, cardHeight: 430 })).toBe("pane");
    // A wide side pane stays in wide mode even when the expanded content exceeds viewport height.
    expect(surfaceOf({ displayMode: "inline", width: 1360, height: 680, cardHeight: 940 })).toBe("wide");
  });

  test("a chat card stays a chat card", () => {
    expect(surfaceOf({ width: 620, height: 300 })).toBe("inline");
    // The host caps the height.
    expect(surfaceOf({ displayMode: "inline", maxHeight: 800, width: 620, height: 640 })).toBe("inline");
    // The host sized the frame to a card that grew when a row was opened.
    expect(surfaceOf({ width: 620, height: 640, cardHeight: 640 })).toBe("inline");
  });

  test("side-pane control plane resets card max-width and computes edge gutter from container percentage", () => {
    const html = readFileSync(new URL("./html/artifacts.html", import.meta.url), "utf8");
    expect(html).toContain("[data-pane] .card{padding:0;max-width:none;width:100%;height:100vh");
    expect(html).toContain("[data-pane] .cp{flex:1;min-height:0;");
    expect(html).toContain("[data-pane] .c-link-fallback{flex:none;");
    expect(html).toContain("--edge:max(20px,(100% - 1280px)/2)");
    expect(html).not.toContain("(100vw - 1000px)/2");
  });
});

describe("text", () => {
  test("Markdown reads as one plain line, even cut off inside a link", () => {
    expect(plainText("**APPROVE** for `#12`.\n\nSee [the PR](https://example.org/pr/12)")).toBe("APPROVE for #12. See the PR");
    expect(plainText("## Merged [#12](https://exam")).toBe("Merged #12");
    expect(plainText("copy *.ts and 2 * 3")).toBe("copy *.ts and 2 * 3");
    expect(unmarked("# Brief\n\n- **one**\n- two\n")).toBe("Brief\n\n- one\n- two");
    expect(plainText("[redacted]")).toBeNull();
    expect(plainText(null)).toBeNull();
  });

  test("a generated session id is not a title or a name", () => {
    expect(firstText("session-a1b2c3-d4e5f6-relay-agent", null, "Fix the board")).toBe("Fix the board");
    expect(firstText(null, " ")).toBeNull();
    expect(agentLabel("session-a1b2c3-d4e5f6.fixer.host-a")).toBe("fixer.host-a");
    expect(agentLabel("session-a1b2c3-d4e5f6")).toBeNull();
    expect(agentLabel("opus.host-a")).toBe("opus.host-a");
  });
});
