/**
 * Removes the style rules that a page can never match.
 *
 * Every Scout page used to carry the full shared stylesheet (about 100 KB),
 * although each page uses a fraction of it. A rule is kept when every class
 * that its selector requires can occur in the page's script. Rules without a
 * required class (`:root`, `html`, `[hidden]`, `button:hover`) are always kept.
 *
 * "Can occur" is decided generously, so that a rule is never dropped by
 * mistake:
 *
 * - the class name appears anywhere in the script, or
 * - the script builds it: a literal ends in one of its hyphen prefixes and is
 *   followed by an interpolation or a closing quote (`tone-${state}`,
 *   `"tone-" + state`), or a literal starts with one of its hyphen suffixes
 *   (`${kind}-badge`, `kind + "-badge"`).
 *
 * Classes inside `:not()`, `:is()`, `:has()` and other functional pseudo
 * classes are not required, so those rules stay. Comments stay with the rules
 * that follow them. Unused Scout theme colors can be dropped after pruning the selectors.
 */

type CssNode =
  | { kind: "comment"; lead: string; text: string }
  | { kind: "rule"; lead: string; prelude: string; block: string }
  | { kind: "group"; lead: string; prelude: string; children: CssNode[]; tail: string }
  | { kind: "raw"; lead: string; text: string };

const GROUP_AT_RULES = /^@(media|supports|container|layer|scope|document)\b/i;

/** Index just past the string literal that starts at `start`. */
function skipString(css: string, start: number): number {
  const quote = css[start];
  let i = start + 1;
  while (i < css.length && css[i] !== quote) {
    if (css[i] === "\\") i++;
    i++;
  }
  return i + 1;
}

/** Index just past the `}` that closes the block opened at `open`. */
function skipBlock(css: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      i = skipString(css, i);
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
      continue;
    }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  throw new Error(`Unclosed CSS block at offset ${open}`);
}

function parse(css: string): { nodes: CssNode[]; tail: string } {
  const nodes: CssNode[] = [];
  let i = 0;
  while (true) {
    const leadStart = i;
    while (i < css.length && /\s/.test(css[i])) i++;
    const lead = css.slice(leadStart, i);
    if (i >= css.length) return { nodes, tail: lead };
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) throw new Error(`Unclosed CSS comment at offset ${i}`);
      nodes.push({ kind: "comment", lead, text: css.slice(i, end + 2) });
      i = end + 2;
      continue;
    }
    // Read the prelude up to the block or the end of the statement.
    const start = i;
    let parens = 0;
    while (i < css.length) {
      const ch = css[i];
      if (ch === '"' || ch === "'") {
        i = skipString(css, i);
        continue;
      }
      if (ch === "(") parens++;
      if (ch === ")") parens--;
      if (parens === 0 && (ch === "{" || ch === ";")) break;
      i++;
    }
    const prelude = css.slice(start, i);
    if (css[i] !== "{") {
      // An at-rule statement such as `@import url(...);`.
      i = Math.min(i + 1, css.length);
      nodes.push({ kind: "raw", lead, text: css.slice(start, i) });
      continue;
    }
    const end = skipBlock(css, i);
    if (GROUP_AT_RULES.test(prelude.trim())) {
      const inner = parse(css.slice(i + 1, end - 1));
      nodes.push({ kind: "group", lead, prelude, children: inner.nodes, tail: inner.tail });
    } else if (prelude.trim().startsWith("@")) {
      // @keyframes, @font-face, @property and the like.
      nodes.push({ kind: "raw", lead, text: css.slice(start, end) });
    } else {
      nodes.push({ kind: "rule", lead, prelude, block: css.slice(i, end) });
    }
    i = end;
  }
}

/** Splits a selector list on its top-level commas. */
function splitSelectors(prelude: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i];
    if (ch === '"' || ch === "'") {
      i = skipString(prelude, i) - 1;
      continue;
    }
    if (ch === "(" || ch === "[") depth++;
    if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      selectors.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  selectors.push(prelude.slice(start));
  return selectors;
}

/** The classes that an element must have for the selector to match. */
export function requiredClasses(selector: string): string[] {
  const classes: string[] = [];
  let depth = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      i = skipString(selector, i) - 1;
      continue;
    }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    else if (ch === "." && depth === 0) {
      const match = /^-?[_a-zA-Z][_a-zA-Z0-9-]*/.exec(selector.slice(i + 1));
      if (match) {
        classes.push(match[0]);
        i += match[0].length;
      }
    }
  }
  return classes;
}

/** Returns a test for whether the given script can put a class on an element. */
export function classUsage(script: string): (className: string) => boolean {
  const cache = new Map<string, boolean>();
  const quotes = ['"', "'", "`"];
  return (className) => {
    const cached = cache.get(className);
    if (cached !== undefined) return cached;
    let used = script.includes(className);
    for (let i = 0; !used && i < className.length; i++) {
      if (className[i] !== "-") continue;
      const prefix = className.slice(0, i + 1);
      const suffix = className.slice(i);
      used =
        script.includes(`${prefix}\${`) ||
        quotes.some((q) => script.includes(`${prefix}${q}`)) ||
        script.includes(`}${suffix}`) ||
        quotes.some((q) => script.includes(`${q}${suffix}`));
    }
    cache.set(className, used);
    return used;
  };
}

function prune(nodes: CssNode[], used: (className: string) => boolean): CssNode[] {
  const kept: (CssNode | null)[] = nodes.map((node) => {
    if (node.kind === "rule") {
      const selectors = splitSelectors(node.prelude);
      const matching = selectors.filter((selector) => requiredClasses(selector).every(used));
      if (matching.length === 0) return null;
      if (matching.length === selectors.length) return node;
      const separator = node.prelude.includes("\n") ? ",\n" : ", ";
      return { ...node, prelude: `${matching.map((s) => s.trim()).join(separator)} ` };
    }
    if (node.kind === "group") {
      const children = prune(node.children, used);
      return children.some((child) => child.kind !== "comment") ? { ...node, children } : null;
    }
    return node;
  });
  // A run of comments describes the rules up to the next comment: keep it
  // when any of those rules is kept.
  const result: CssNode[] = [];
  let i = 0;
  while (i < nodes.length) {
    let j = i;
    while (j < nodes.length && nodes[j].kind === "comment") j++;
    let k = j;
    while (k < nodes.length && nodes[k].kind !== "comment") k++;
    const section = kept.slice(j, k).filter((node): node is CssNode => node !== null);
    if (section.length > 0 || k === j) result.push(...nodes.slice(i, j));
    result.push(...section);
    i = k;
  }
  return result;
}

function print(nodes: CssNode[]): string {
  return nodes
    .map((node) => {
      switch (node.kind) {
        case "comment":
        case "raw":
          return node.lead + node.text;
        case "rule":
          return node.lead + node.prelude + node.block;
        case "group":
          return `${node.lead}${node.prelude}{${print(node.children)}${node.tail}}`;
      }
    })
    .join("");
}

function keyframeName(node: CssNode): string | null {
  if (node.kind !== "raw") return null;
  return /^@(?:-webkit-)?keyframes\s+([^\s{]+)/.exec(node.text)?.[1] ?? null;
}

/** Drops `@keyframes` blocks that no kept rule animates with. */
function pruneKeyframes(nodes: CssNode[]): CssNode[] {
  const rest = print(nodes.filter((node) => keyframeName(node) === null));
  return nodes.filter((node) => {
    const name = keyframeName(node);
    if (name === null) return true;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[\\s:,])${escaped}([\\s;,)!]|$)`, "m").test(rest);
  });
}

/** Returns `css` without the rules that `script` can never match. */
export function pruneCss(css: string, script: string): string {
  const { nodes, tail } = parse(css);
  const kept = pruneKeyframes(prune(nodes, classUsage(script)));
  // cardCss emits the same color names for light and dark. A surviving CSS
  // reference needs both. Keep the full palette if JS accesses it dynamically.
  if (!script.includes("--c-")) {
    const colors = new Set(Array.from(print(kept).matchAll(/var\(\s*(--c-[\w-]+)/g), m => m[1]));
    for (const node of kept) {
      if (node.kind !== "rule" || !node.prelude.startsWith(":root")) continue;
      node.block = node.block.replace(/(--c-[\w-]+):var\(--color-[^;{}]+\);/g,
        (declaration, name) => colors.has(name) ? declaration : "");
    }
  }
  return print(kept) + tail;
}
