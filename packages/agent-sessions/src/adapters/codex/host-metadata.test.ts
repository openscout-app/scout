import { expect, test } from "bun:test";
import { projectCodexAssistantStreamText, projectCodexAssistantText } from "./host-metadata.js";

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
