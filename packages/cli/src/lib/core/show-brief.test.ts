import { required } from "../shared/errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveShowInputs } from "./show-brief.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-show-brief-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(required(tempDirs.pop(), "tempDirs"), { recursive: true, force: true });
  }
});

describe("resolveShowInputs", () => {
  test("bundles a task folder deterministically from README.md with title, caption, questions, and ordered exhibits", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "decisions.tsv"), "ts\tphase\tdecision\n2026-11-30\tframe\tok\n");
    writeFileSync(join(dir, "before.png"), "png-before");
    writeFileSync(join(dir, "after.png"), "png-after");
    writeFileSync(
      join(dir, "README.md"),
      [
        "# Calm Show surface",
        "",
        "Stripped the stacked chrome down to one quiet bar and rendered briefs natively.",
        "",
        "![Before](./before.png)",
        "![After](./after.png)",
        "",
        "See [decision trail](./decisions.tsv).",
        "",
        "## Open questions",
        "- [ ] Keep screenshots paired side by side?",
        "- [ ] Hide receipts by default in pair mode?",
      ].join("\n"),
    );

    const resolved = await resolveShowInputs({ paths: [dir], cwd: dir });
    expect(resolved.title).toBe("Calm Show surface");
    expect(resolved.caption).toBe("Stripped the stacked chrome down to one quiet bar and rendered briefs natively.");
    expect(resolved.questions).toEqual([
      "Keep screenshots paired side by side?",
      "Hide receipts by default in pair mode?",
    ]);
    // Lead README first, visuals next, receipt TSV last.
    expect(resolved.paths.map((p) => p.split("/").pop())).toEqual([
      "README.md",
      "before.png",
      "after.png",
      "decisions.tsv",
    ]);
  });

  test("omits internal receipts automatically when audience is social", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "hero.png"), "png");
    writeFileSync(join(dir, "decisions.tsv"), "ts\tphase\n");
    writeFileSync(join(dir, "changes.diff"), "diff --git");
    writeFileSync(
      join(dir, "SHOW.md"),
      [
        "---",
        "audience: social",
        "title: Launch preview",
        "---",
        "",
        "One calm surface for reviewing agent work.",
        "",
        "![Hero](./hero.png)",
        "[Trail](./decisions.tsv)",
        "[Diff](./changes.diff)",
      ].join("\n"),
    );

    const resolved = await resolveShowInputs({ paths: [dir], cwd: dir });
    expect(resolved.audience).toBe("social");
    expect(resolved.title).toBe("Launch preview");
    expect(resolved.paths.map((p) => p.split("/").pop())).toEqual(["SHOW.md", "hero.png"]);
  });

  test("explicit flags override extracted Markdown metadata", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "brief.md"), "# Extracted title\n\nExtracted caption.\n\n## Questions\n- Extracted Q?\n");

    const resolved = await resolveShowInputs({
      paths: ["brief.md"],
      cwd: dir,
      title: "Override title",
      caption: "Override caption",
      questions: ["Override Q?"],
      audience: "review",
    });

    expect(resolved.title).toBe("Override title");
    expect(resolved.caption).toBe("Override caption");
    expect(resolved.questions).toEqual(["Override Q?"]);
    expect(resolved.audience).toBe("review");
  });
});
