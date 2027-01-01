export type CodexHostDirectiveMetadata = {
  kind: "directive";
  name: string;
  raw: string;
};

export type CodexMemoryCitationMetadata = {
  kind: "memory_citation";
  raw: string;
  citationEntries: string[];
  rolloutIds: string[];
};

export type CodexHostMetadata = CodexHostDirectiveMetadata | CodexMemoryCitationMetadata;

const CODEX_HOST_DIRECTIVE_NAMES = new Set([
  "code-comment",
  "created-thread",
  "git-commit",
  "git-create-branch",
  "git-create-pr",
  "git-push",
  "git-stage",
]);

const CITATION_OPEN = "<oai-mem-citation>";
const CLIPPED_OPEN = CITATION_OPEN.slice(1);
const CITATION_ENTRIES = "<citation_entries>";
const CITATION_CLOSE = "</oai-mem-citation>";

/** Project the original assistant text before flattening, clipping or sharing it.
 * Standalone host markup counts. Fenced examples stay in the answer. */
export function projectCodexAssistantText(rawText: string) {
  return project(rawText, false);
}

export function projectCodexAssistantStreamText(rawText: string) {
  return project(rawText, true);
}

function project(rawText: string, streaming: boolean): { text: string; hostMetadata: CodexHostMetadata[] } {
  const hostMetadata: CodexHostMetadata[] = [];
  if (!streaming && !rawText.includes("oai-mem-citation>") && !rawText.includes("::")) {
    return { text: rawText.trim(), hostMetadata };
  }

  const lines = rawText.split(/\r?\n/u);
  const visible: string[] = [];
  let fence = "";
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    // A list marker can introduce a fenced block. Backticks in a backtick
    // fence's info string disqualify it (for example, an inline code span).
    const marker = /^(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*(`{3,}(?!`)(?=[^`]*$)|~{3,})/u.exec(trimmed)?.[1];
    if (fence || marker) {
      if (!fence) fence = marker!;
      else if (marker?.startsWith(fence) && marker === trimmed) fence = "";
      start = -1;
      visible.push(line);
      continue;
    }

    // For a clipped opener, require the citation section too.
    const next = trimmed === CLIPPED_OPEN ? lines[i + 1]?.trimStart() : undefined;
    if (streaming && next !== undefined && i === lines.length - 2 && CITATION_ENTRIES.startsWith(next)) break;
    if (trimmed.startsWith(CITATION_OPEN) || next?.startsWith(CITATION_ENTRIES)) {
      start = visible.length;
    }
    if (start >= 0) {
      visible.push(line);
      if (trimmed.endsWith(CITATION_CLOSE)) {
        hostMetadata.push(parseCodexMemoryCitation(visible.splice(start).join("\n").trim()));
        start = -1;
      }
      continue;
    }

    const directive = parseCodexHostDirective(line);
    if (directive) {
      hostMetadata.push(directive);
      continue;
    }
    // Append-only deltas cannot retract the prefix of a split opening tag.
    if (streaming && i === lines.length - 1
      && (CITATION_OPEN.startsWith(trimmed) || CLIPPED_OPEN.startsWith(trimmed)
        || isPotentialCodexHostDirectiveStart(line))) break;
    visible.push(line);
  }

  if (streaming && start >= 0) visible.length = start;
  return { text: visible.join("\n").trim(), hostMetadata };
}

function parseCodexHostDirective(line: string): CodexHostDirectiveMetadata | null {
  const trimmed = line.trim();
  const match = /^::([a-z][a-z0-9-]*)\{.*\}$/u.exec(trimmed);
  if (!match) {
    return null;
  }
  const name = match[1]!;
  if (!CODEX_HOST_DIRECTIVE_NAMES.has(name)) {
    return null;
  }
  return {
    kind: "directive",
    name,
    raw: trimmed,
  };
}

function parseCodexMemoryCitation(raw: string): CodexMemoryCitationMetadata {
  return {
    kind: "memory_citation",
    raw,
    citationEntries: parseCodexCitationSection(raw, "citation_entries"),
    rolloutIds: parseCodexCitationSection(raw, "rollout_ids"),
  };
}

function parseCodexCitationSection(raw: string, tag: "citation_entries" | "rollout_ids"): string[] {
  const pattern = new RegExp(`<${tag}>\\s*([\\s\\S]*?)\\s*<\\/${tag}>`, "u");
  const match = pattern.exec(raw);
  if (!match) {
    return [];
  }
  return match[1]!
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isPotentialCodexHostDirectiveStart(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === ":") return true;
  if (!trimmed.startsWith("::")) {
    return false;
  }

  const fragment = trimmed.slice(2).split(/[{\s]/u)[0] ?? "";
  if (!fragment) {
    return true;
  }
  return Array.from(CODEX_HOST_DIRECTIVE_NAMES).some((name) => name.startsWith(fragment) || fragment.startsWith(name));
}
