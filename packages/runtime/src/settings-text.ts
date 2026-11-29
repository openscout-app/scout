import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  modify,
  parse,
  parseTree,
  printParseErrorCode,
  SyntaxKind,
  type Node,
  type ParseError,
} from "jsonc-parser";

/**
 * Read and edit a harness settings file as text. Harnesses accept comments and
 * trailing commas in their settings, and operators format them by hand, so
 * Scout parses them as JSONC and writes only the parts its change touches.
 */

type JsonPath = (string | number)[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse settings text that may hold comments or trailing commas. Empty text is `{}`. */
export function parseSettingsText(text: string): unknown {
  if (!text.trim()) return {};
  const errors: ParseError[] = [];
  const value = parse(text, errors, { allowTrailingComma: true, disallowComments: false, allowEmptyContent: true });
  const first = errors[0];
  if (first) throw new SyntaxError(`${printParseErrorCode(first.error)} at offset ${first.offset}`);
  return value;
}

/** Deep equality that ignores key order. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => jsonEqual(value, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => key in b && jsonEqual(a[key], b[key]));
  }
  return false;
}

/** Insert `value` (already JSON text) after the last child of an object or array node. */
export function insertJsonText(text: string, container: Node, value: string): string {
  const last = container.children?.at(-1);
  const offset = last ? last.offset + last.length : container.offset + 1;
  return text.slice(0, offset) + (last ? "," : "") + value + text.slice(offset);
}

function commas(text: string, start: number, end: number): number[] {
  const scanner = createScanner(text.slice(start, end));
  const out: number[] = [];
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    if (token === SyntaxKind.CommaToken) out.push(start + scanner.getTokenOffset());
  }
  return out;
}

/** Remove one node (a property or an array item) and one separating comma, keeping other whitespace and comments. */
export function removeJsonNode(text: string, node: Node): string {
  const siblings = node.parent?.children ?? [];
  const index = siblings.indexOf(node);
  const prev = siblings[index - 1], next = siblings[index + 1];
  const candidates = prev ? commas(text, prev.offset + prev.length, node.offset) : next ? commas(text, node.offset + node.length, next.offset) : [];
  const comma = prev ? candidates.at(-1) : candidates[0];
  let nextText = text.slice(0, node.offset) + text.slice(node.offset + node.length);
  if (comma !== undefined) {
    const position = comma > node.offset ? comma - node.length : comma;
    nextText = nextText.slice(0, position) + nextText.slice(position + 1);
  }
  return nextText;
}

/** The indexes of `from` that `to` keeps, when `to` is `from` with some items taken out. */
function keptIndexes(from: unknown[], to: unknown[]): Set<number> | null {
  const kept = new Set<number>();
  let j = 0;
  for (let i = 0; i < from.length && j < to.length; i++) {
    if (jsonEqual(from[i], to[j])) { kept.add(i); j++; }
  }
  return j === to.length ? kept : null;
}

/**
 * `text` changed from `before` to `next`, touching only what differs: a key
 * added, removed or replaced, an array item appended or taken out. What Scout
 * inserts is compact JSON; comments, key order and formatting elsewhere stay
 * byte for byte. When the edited text would not parse back to `next`, the
 * whole file is written fresh instead.
 */
export function editSettingsText(text: string | null, before: unknown, next: unknown): string {
  const fresh = JSON.stringify(next, null, 2) + "\n";
  if (text === null || !text.trim()) return fresh;
  let out = text;
  const nodeAt = (path: JsonPath): Node => {
    const root = parseTree(out, [], { allowTrailingComma: true, disallowComments: false });
    const node = root && (path.length ? findNodeAtLocation(root, path) : root);
    if (!node) throw new Error(`no node at ${JSON.stringify(path)}`);
    return node;
  };
  const remove = (path: JsonPath, isProperty: boolean) => {
    const node = nodeAt(path);
    out = removeJsonNode(out, isProperty ? node.parent! : node);
  };
  const append = (path: JsonPath, json: string) => { out = insertJsonText(out, nodeAt(path), json); };
  const replace = (path: JsonPath, value: unknown) => { out = applyEdits(out, modify(out, path, value, {})); };
  const walk = (path: JsonPath, from: unknown, to: unknown): void => {
    if (jsonEqual(from, to)) return;
    if (isRecord(from) && isRecord(to)) {
      for (const key of Object.keys(from)) if (!(key in to)) remove([...path, key], true);
      for (const [key, value] of Object.entries(to)) {
        if (key in from) walk([...path, key], from[key], value);
        else append(path, `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
      }
      return;
    }
    if (Array.isArray(from) && Array.isArray(to)) {
      if (to.length < from.length) {
        const kept = keptIndexes(from, to);
        if (kept) {
          for (let i = from.length - 1; i >= 0; i--) if (!kept.has(i)) remove([...path, i], false);
          return;
        }
      } else if (to.length > from.length && from.every((value, i) => jsonEqual(value, to[i]))) {
        for (let i = from.length; i < to.length; i++) append(path, JSON.stringify(to[i]));
        return;
      } else if (to.length === from.length) {
        from.forEach((value, i) => walk([...path, i], value, to[i]));
        return;
      }
    }
    if (path.length === 0) throw new Error("root changed shape");
    replace(path, to);
  };
  try {
    walk([], before, next);
    return jsonEqual(parseSettingsText(out), next) ? out : fresh;
  } catch {
    return fresh;
  }
}
