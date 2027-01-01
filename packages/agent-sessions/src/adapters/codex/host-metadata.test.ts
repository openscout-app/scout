import { expect, test } from "bun:test";
import { projectCodexAssistantStreamText, projectCodexAssistantText } from "./host-metadata.js";
import { createCodexEventNormalizer } from "./normalizer.js";

const citation = [
  "<oai-mem-citation>",
  "<citation_entries>",
  "MEMORY.md:4-5|note=[The prior decision]",
  "</citation_entries>",
  "<rollout_ids>",
  "example-run",
  "</rollout_ids>",
  "</oai-mem-citation>",
].join("\n");

test("a streamed citation never emits any of its prefix and is still available on completion", () => {
  for (let i = 0; i <= citation.length; i++) {
    expect(projectCodexAssistantStreamText("Done.\n\n" + citation.slice(0, i)).text).toBe("Done.");
  }
  for (const block of [citation, citation.replaceAll("\n", "\r\n"), citation.slice(1)]) {
    const result = projectCodexAssistantText("Done.\n\n" + block);
    expect(result.text).toBe("Done.");
    expect(result.hostMetadata).toMatchObject([{
      kind: "memory_citation", citationEntries: ["MEMORY.md:4-5|note=[The prior decision]"], rolloutIds: ["example-run"],
    }]);
  }
});

test("literal examples survive alongside a real footer", () => {
  const example = [
    "Use <oai-mem-citation> on its own line.", "~~~~xml", citation, "::git-stage{}", "~~~~",
    "An unknown directive", "::unknown{}", "A hard break  ", "continues here.",
  ].join("\n");
  for (const read of [projectCodexAssistantStreamText, projectCodexAssistantText]) {
    const result = read(example + "\n\n" + citation);
    expect(result.text).toBe(example);
    expect(result.hostMetadata).toHaveLength(1);
  }
  expect(projectCodexAssistantText("<oai-mem-citation> is an opening tag.").text).toBe("<oai-mem-citation> is an opening tag.");
});

test("inline code spans and fenced list items cannot hide a following footer from the reader", () => {
  for (const example of ["```foo```", "- ```ts\n  const answer = 42;\n  ```", "1. ~~~\n   code\n   ~~~"]) {
    for (const read of [projectCodexAssistantStreamText, projectCodexAssistantText]) {
      const result = read(example + "\n\n" + citation);
      expect(result.text).toBe(example);
      expect(result.hostMetadata).toHaveLength(1);
    }
  }
});

test("character deltas never expose a prefix or strand the text after a directive or clipped citation", () => {
  for (const body of [citation, citation.slice(1), "::git-stage{}", "::git-commit{message=\"done\"}"]) {
    let sequence = 0;
    let visible = "";
    const normalizer = createCodexEventNormalizer({
      sessionId: "test", now: () => "2026-01-01T00:00:00Z", nextId: () => String(sequence),
    });
    const send = (method: string, params: object) => {
      for (const event of normalizer.ingest({ source: "harness", sequence: sequence++, payload: { method, params } })) {
        if (event.event === "block:start" && event.block.type === "text") visible += event.block.text;
        if (event.event === "block:delta") visible += event.text;
      }
    };
    const text = "Done.\n" + body + "\nAfter";
    const expected = "Done.\nAfter";
    send("turn/started", { turn: { id: "t" } });
    send("item/started", { turnId: "t", item: { type: "agentMessage", id: "a", text: "" } });
    for (const delta of text) {
      send("item/agentMessage/delta", { turnId: "t", itemId: "a", delta });
      expect(expected.startsWith(visible)).toBe(true);
    }
    expect(visible).toBe(expected);
    send("item/completed", { turnId: "t", item: { type: "agentMessage", id: "a", text } });
    expect(visible).toBe(expected);
  }
});
