import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { SHOW_AUDIENCES, SHOW_LIMITS, type ShowAudience } from "@openscout/protocol";

const MAX_BRIEF_READ_BYTES = 256 * 1024;
const VISUAL_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".mp4", ".webm", ".mov", ".html", ".pdf"]);
const RECEIPT_EXTS = new Set([".tsv", ".csv", ".diff", ".patch", ".log", ".txt", ".json"]);
const INTERNAL_RECEIPT_EXTS = new Set([".tsv", ".diff", ".patch", ".log"]);

export interface ResolveShowInputsOptions {
  paths: string[];
  cwd: string;
  title?: string;
  caption?: string;
  questions?: string[];
  audience?: ShowAudience;
}

export interface ResolvedShowInputs {
  paths: string[];
  title?: string;
  caption?: string;
  questions: string[];
  audience?: ShowAudience;
}

function isValidAudience(value: string | undefined): value is ShowAudience {
  return Boolean(value && (SHOW_AUDIENCES as readonly string[]).includes(value));
}

function fileSortRank(filePath: string, leadPath?: string): number {
  if (leadPath && filePath === leadPath) return 0;
  const ext = extname(filePath).toLowerCase();
  if (VISUAL_EXTS.has(ext)) return 1;
  if (RECEIPT_EXTS.has(ext)) return 3;
  return 2;
}

function stripFrontmatter(raw: string): {
  body: string;
  frontmatter: Record<string, string>;
} {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return { body: normalized, frontmatter: {} };
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) return { body: normalized, frontmatter: {} };

  const block = normalized.slice(4, endIdx);
  const frontmatter: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const value = match[2]!.replace(/^["']|["']$/g, "").trim();
    if (value) frontmatter[key] = value;
  }
  return { body: normalized.slice(endIdx + 5), frontmatter };
}

function parseMarkdownBrief(raw: string): {
  title?: string;
  caption?: string;
  audience?: ShowAudience;
  questions: string[];
  localRefs: string[];
} {
  const { body, frontmatter } = stripFrontmatter(raw);
  const lines = body.split("\n");

  let title = frontmatter.title;
  let caption = frontmatter.caption;
  const audience = isValidAudience(frontmatter.audience?.toLowerCase())
    ? (frontmatter.audience!.toLowerCase() as ShowAudience)
    : undefined;
  const questions: string[] = [];
  const localRefs: string[] = [];

  let inCodeFence = false;
  let inQuestionsSection = false;
  let paragraphLines: string[] = [];

  const flushParagraph = () => {
    if (caption || paragraphLines.length === 0) {
      paragraphLines = [];
      return;
    }
    const text = paragraphLines
      .join(" ")
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text) {
      caption = text.length > 280 ? `${text.slice(0, 277).trimEnd()}...` : text;
    }
    paragraphLines = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      flushParagraph();
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    // Extract relative links/images from non-code lines.
    const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(line)) !== null) {
      const target = m[1]!.replace(/^<|>$/g, "").split("#")[0]!.split("?")[0]!.trim();
      if (!target || target.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      localRefs.push(target);
    }

    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1) {
      flushParagraph();
      inQuestionsSection = false;
      if (!title) title = h1[1]!.trim();
      continue;
    }

    const h2 = /^#{2,3}\s+(.+)$/.exec(trimmed);
    if (h2) {
      flushParagraph();
      const heading = h2[1]!.trim().toLowerCase();
      inQuestionsSection = /^(?:open\s+)?(?:questions?|decisions?|open\s+calls?)\b/.test(heading);
      continue;
    }

    if (inQuestionsSection) {
      const item = /^(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(trimmed);
      if (item && questions.length < SHOW_LIMITS.maxQuestions) {
        const cleaned = item[1]!.trim();
        if (cleaned) questions.push(cleaned.slice(0, SHOW_LIMITS.questionCharacters));
      }
      continue;
    }

    if (!trimmed) {
      flushParagraph();
      continue;
    }

    if (
      !caption &&
      !trimmed.startsWith(">") &&
      !trimmed.startsWith("!") &&
      !trimmed.startsWith("|") &&
      !/^(?:[-*+]|\d+\.)\s+/.test(trimmed) &&
      !/^---+$/.test(trimmed)
    ) {
      paragraphLines.push(trimmed);
    } else {
      flushParagraph();
    }
  }
  flushParagraph();

  return { title, caption, audience, questions, localRefs };
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function resolveDirectoryEntries(dirPath: string): Promise<{ leadBrief?: string; files: string[] }> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const regular = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => resolve(dirPath, entry.name))
    .sort((a, b) => basename(a).localeCompare(basename(b)));

  const showMd = regular.find((p) => basename(p).toLowerCase() === "show.md");
  const readmeMd = regular.find((p) => basename(p).toLowerCase() === "readme.md");
  const leadBrief = showMd ?? readmeMd;
  return { leadBrief, files: regular };
}

/**
 * Deterministic, zero-inference Show input bundler:
 * - Directory path -> picks SHOW.md or README.md as lead brief (or bundles regular files inside).
 * - Markdown brief -> extracts title, lead caption, open questions, and referenced local artifacts.
 * - Orders exhibits cleanly: brief first, visuals next, receipts (.tsv/.diff/.log) last.
 */
export async function resolveShowInputs(options: ResolveShowInputsOptions): Promise<ResolvedShowInputs> {
  const explicitFiles: Array<{ raw: string; abs: string }> = [];
  let leadBrief: string | undefined;
  let dirSiblingFiles: string[] = [];

  for (const rawPath of options.paths) {
    const abs = resolve(options.cwd, rawPath);
    let info;
    try {
      info = await stat(abs);
    } catch {
      explicitFiles.push({ raw: rawPath, abs });
      continue;
    }

    if (info.isDirectory()) {
      const dir = await resolveDirectoryEntries(abs);
      if (dir.leadBrief && !leadBrief) {
        leadBrief = dir.leadBrief;
        explicitFiles.push({ raw: dir.leadBrief, abs: dir.leadBrief });
      }
      dirSiblingFiles.push(...dir.files);
    } else {
      explicitFiles.push({ raw: rawPath, abs });
      if (!leadBrief && extname(abs).toLowerCase() === ".md") {
        leadBrief = abs;
      }
    }
  }

  let title = options.title;
  let caption = options.caption;
  let audience = options.audience;
  let questions = [...(options.questions ?? [])];
  const autoDiscovered: string[] = [];

  if (leadBrief && (await isRegularFile(leadBrief))) {
    const info = await stat(leadBrief).catch(() => null);
    if (info && info.size <= MAX_BRIEF_READ_BYTES) {
      const content = await readFile(leadBrief, "utf8").catch(() => "");
      const parsed = parseMarkdownBrief(content);
      if (!title && parsed.title) title = parsed.title.slice(0, SHOW_LIMITS.titleCharacters);
      if (caption === undefined && parsed.caption) caption = parsed.caption;
      if (!audience && parsed.audience) audience = parsed.audience;
      if (questions.length === 0 && parsed.questions.length > 0) questions = parsed.questions;

      const baseDir = dirname(leadBrief);
      for (const relRef of parsed.localRefs) {
        if (isAbsolute(relRef)) continue;
        const candidate = resolve(baseDir, relRef);
        if (await isRegularFile(candidate)) {
          autoDiscovered.push(candidate);
        }
      }
    }
  }

  // If a directory was passed without a brief, include its regular files directly.
  if (!leadBrief && dirSiblingFiles.length > 0) {
    autoDiscovered.push(...dirSiblingFiles);
  } else if (leadBrief && dirSiblingFiles.length > 0) {
    // Include unreferenced visual/receipt files dropped alongside README.md in the task folder.
    for (const file of dirSiblingFiles) {
      if (file !== leadBrief) autoDiscovered.push(file);
    }
  }

  // If nothing was expanded from a directory or Markdown brief, preserve caller paths verbatim.
  const expanded = dirSiblingFiles.length > 0 || autoDiscovered.length > 0;
  if (!expanded) {
    const seenRaw = new Set<string>();
    const passthrough: string[] = [];
    for (const item of explicitFiles) {
      if (seenRaw.has(item.abs)) continue;
      seenRaw.add(item.abs);
      passthrough.push(item.raw);
    }
    return {
      paths: passthrough.slice(0, SHOW_LIMITS.maxPacketFiles),
      ...(title ? { title } : {}),
      ...(caption !== undefined ? { caption } : {}),
      questions,
      ...(audience ? { audience } : {}),
    };
  }

  const seen = new Set<string>();
  const combined: string[] = [];

  for (const item of explicitFiles) {
    if (!seen.has(item.abs)) {
      seen.add(item.abs);
      combined.push(item.abs);
    }
  }

  for (const file of autoDiscovered) {
    if (seen.has(file)) continue;
    // Social shares automatically omit internal audit receipts unless explicitly named by caller.
    if (audience === "social" && INTERNAL_RECEIPT_EXTS.has(extname(file).toLowerCase())) {
      continue;
    }
    seen.add(file);
    combined.push(file);
  }

  // Keep brief first, visuals next, receipts last when auto-bundled.
  const ordered =
    leadBrief || dirSiblingFiles.length > 0
      ? [...combined].sort((a, b) => fileSortRank(a, leadBrief) - fileSortRank(b, leadBrief))
      : combined;

  return {
    paths: ordered.slice(0, SHOW_LIMITS.maxPacketFiles),
    ...(title ? { title } : {}),
    ...(caption !== undefined ? { caption } : {}),
    questions,
    ...(audience ? { audience } : {}),
  };
}
