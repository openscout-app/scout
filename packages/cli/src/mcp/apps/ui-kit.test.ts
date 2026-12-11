import { describe, expect, test } from "bun:test";
import { harnessCoin, harnessKey } from "./ui-kit";

describe("harnessCoin", () => {
  test("folds harness aliases to one mark", () => {
    expect(harnessKey("claude-code")).toBe("claude");
    expect(harnessKey("xAI")).toBe("grok");
    expect(harnessKey("openai")).toBe("codex");
    expect(harnessKey("unknown-harness")).toBeNull();
  });

  test("draws a black-and-white brand in the ink, on no image plate", () => {
    const html = harnessCoin("grok");
    expect(html).toContain('class="hcoin"');
    expect(html).toContain('data-shape="plate"');
    expect(html).not.toContain("--hcoin-tint");
    expect(html).not.toContain("<rect");
    expect(html).not.toContain("<image");
  });

  test("tints a brand-coloured harness and honours shape, size and live", () => {
    const html = harnessCoin("claude", { shape: "coin", size: "sm", live: true });
    expect(html).toContain("--hcoin-tint:#d97757");
    expect(html).toContain('data-shape="coin"');
    expect(html).toContain('data-size="sm"');
    expect(html).toContain("hcoin-live");
  });

  test("falls back to a monogram for a harness with no mark", () => {
    const html = harnessCoin("mystery", { label: "ops.bot" });
    expect(html).toContain("data-mono");
    expect(html).toContain(">OB<");
  });
});
