import { createScanner, findNodeAtLocation, getNodeValue, parseTree, SyntaxKind, type Node, type ParseError } from "jsonc-parser";
import { claudeAdapter } from "./adapters/claude.js";
import { antigravityAdapter } from "./adapters/antigravity.js";
import { shellQuote } from "../harness-hooks.js";
import type { LifecycleAdapter, LifecyclePoint } from "./types.js";

export type SettingsHarness = "claude" | "antigravity";
const marker = (name: string) => '"\\u' + name.charCodeAt(0).toString(16).padStart(4, "0") + name.slice(1) + '"';
function tree(text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || root?.type !== "object") throw new Error("Harness settings must contain a valid JSON object");
  return root;
}
function nodeAt(text: string, path: (string | number)[]): Node | undefined { return findNodeAtLocation(tree(text), path); }
function insert(text: string, container: Node, value: string): string {
  const children = container.children ?? [];
  const last = children.at(-1);
  const offset = last ? last.offset + last.length : container.offset + 1;
  return text.slice(0, offset) + (last ? "," : "") + value + text.slice(offset);
}
function commas(text: string, start: number, end: number): number[] {
  const scanner = createScanner(text.slice(start, end)); const out: number[] = [];
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    if (token === SyntaxKind.CommaToken) out.push(start + scanner.getTokenOffset());
  }
  return out;
}
/** Remove only the owned node and one separating comma, preserving other whitespace and comments. */
function removeNode(text: string, node: Node): string {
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
function ownCommand(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const hooks = (value as { hooks?: unknown }).hooks;
  return Array.isArray(hooks) && hooks.some(hook => hook && typeof hook === "object" && typeof hook.command === "string" && hook.command.includes("openscout-lifecycle.sh"));
}
function generatedKey(text: string, property: Node): boolean {
  const key = property.children?.[0];
  return Boolean(key && text.slice(key.offset, key.offset + key.length).startsWith('"\\u'));
}
function hookCommand(wrapper: string, harness: SettingsHarness, point: string): string { return shellQuote(wrapper) + " " + harness + " " + point; }

/** A non-silent hook must use its harness-specific path, never the wrapper. */
export function assertSilentHookSafe(adapter: LifecycleAdapter, point: LifecyclePoint): void {
  if (adapter.silentSafe[point] !== true) throw new Error("A silent lifecycle hook is not safe for " + adapter.harness + " " + point);
}

/** Add only lifecycle-owned fragments; no other source bytes are rewritten. */
export function applyLifecycleSettings(text: string, harness: SettingsHarness, wrapper: string): string {
  tree(text);
  if (harness === "antigravity") {
    const path = ["openscout-lifecycle"];
    const adapter = antigravityAdapter("");
    if (!Object.values(adapter.silentSafe).some(Boolean)) return text;
    if (!nodeAt(text, path)) text = insert(text, tree(text), marker("openscout-lifecycle") + ":{}");
    if (nodeAt(text, path)?.type !== "object") throw new Error("Antigravity lifecycle entry must be an object");
    for (const [lifecyclePoint, point] of Object.entries(adapter.points)) {
      if (!point || adapter.silentSafe[lifecyclePoint as LifecyclePoint] !== true) continue;
      assertSilentHookSafe(adapter, lifecyclePoint as LifecyclePoint);
      let list = nodeAt(text, [...path, point]);
      if (!list) {
        text = insert(text, nodeAt(text, path)!, marker(point) + ":[]");
        list = nodeAt(text, [...path, point]);
      }
      if (!list || list.type !== "array") throw new Error("Antigravity " + point + " hooks must be an array");
      const hasOurs = list.children?.some(child => {
        const value = getNodeValue(child) as { command?: unknown } | undefined;
        return (typeof value?.command === "string" && value.command.includes("openscout-lifecycle.sh")) || ownCommand(value);
      });
      if (hasOurs) continue;
      const hook = { type: "command", command: hookCommand(wrapper, harness, point), timeout: 10 };
      const value = point === "Stop" ? hook : { matcher: "ask_question|run_command|write_file|edit_file|read_file", hooks: [hook] };
      text = insert(text, list, JSON.stringify(value));
    }
    return text;
  }
  if (!nodeAt(text, ["hooks"])) text = insert(text, tree(text), marker("hooks") + ":{}");
  const hooks = nodeAt(text, ["hooks"]);
  if (!hooks || hooks.type !== "object") throw new Error("Claude hooks must be an object");
  const adapter = claudeAdapter("");
  for (const [lifecyclePoint, point] of Object.entries(adapter.points)) {
    if (!point) continue;
    assertSilentHookSafe(adapter, lifecyclePoint as LifecyclePoint);
    let array = nodeAt(text, ["hooks", point]);
    if (!array) {
      text = insert(text, nodeAt(text, ["hooks"])!, marker(point) + ":[]");
      array = nodeAt(text, ["hooks", point]);
    }
    if (!array || array.type !== "array") throw new Error("Claude " + point + " hooks must be an array");
    if ((array.children ?? []).some(child => ownCommand(getNodeValue(child)))) continue;
    const value = { hooks: [{ type: "command", command: hookCommand(wrapper, harness, point) }] };
    text = insert(text, array, JSON.stringify(value));
  }
  return text;
}

/** Remove only lifecycle entries, keeping comments and changes made after apply. */
export function removeLifecycleSettings(text: string, harness: SettingsHarness): string {
  tree(text);
  if (harness === "antigravity") {
    const path = ["openscout-lifecycle"];
    const entry = nodeAt(text, path);
    if (!entry || entry.type !== "object") return text;
    const isOwned = (node: Node): boolean => {
      const value = getNodeValue(node) as { command?: unknown } | undefined;
      return typeof value?.command === "string" && value.command.includes("openscout-lifecycle.sh");
    };
    for (const point of Object.values(antigravityAdapter("").points)) {
      if (!point) continue;
      for (;;) {
        const list = nodeAt(text, [...path, point]);
        if (!list || list.type !== "array") break;
        const direct = list.children?.find(isOwned);
        if (direct) { text = removeNode(text, direct); continue; }
        const group = list.children?.find(child => child.type === "object" && child.children?.some(prop => {
          if (getNodeValue(prop.children![0]!) !== "hooks") return false;
          return prop.children?.[1]?.children?.some(isOwned) ?? false;
        }));
        if (!group) break;
        const handlers = findNodeAtLocation(group, ["hooks"]);
        const owned = handlers?.children?.find(isOwned);
        if (!owned) break;
        if (handlers?.children?.length === 1 && group.children?.every(prop => ["matcher", "hooks"].includes(getNodeValue(prop.children![0]!)))) text = removeNode(text, group);
        else text = removeNode(text, owned);
      }
      const parent = nodeAt(text, path);
      const property = parent?.children?.find(item => getNodeValue(item.children![0]!) === point);
      const value = property?.children?.[1];
      if (property && value?.type === "array" && !value.children?.length && generatedKey(text, property)) text = removeNode(text, property);
    }
    const root = tree(text);
    const property = root.children?.find(item => getNodeValue(item.children![0]!) === "openscout-lifecycle");
    const value = property?.children?.[1];
    return property && value?.type === "object" && !value.children?.length && generatedKey(text, property) ? removeNode(text, property) : text;
  }
  for (const point of Object.values(claudeAdapter("").points)) {
    if (!point) continue;
    for (;;) {
      const array = nodeAt(text, ["hooks", point]);
      const own = array?.children?.find(child => ownCommand(getNodeValue(child)));
      if (!own) break;
      const handlers = findNodeAtLocation(own, ["hooks"]);
      const ownedHandler = handlers?.children?.find(child => {
        const value = getNodeValue(child) as { command?: unknown } | undefined;
        return typeof value?.command === "string" && value.command.includes("openscout-lifecycle.sh");
      });
      if (!ownedHandler) break;
      if (handlers?.children?.length === 1 && own.children?.length === 1) text = removeNode(text, own);
      else text = removeNode(text, ownedHandler);
    }
    const hooks = nodeAt(text, ["hooks"]);
    const property = hooks?.children?.find(item => getNodeValue(item.children![0]!) === point);
    const value = property?.children?.[1];
    if (property && value?.type === "array" && !value.children?.length && generatedKey(text, property)) text = removeNode(text, property);
  }
  const root = tree(text);
  const hooksProperty = root.children?.find(item => getNodeValue(item.children![0]!) === "hooks");
  const hooksValue = hooksProperty?.children?.[1];
  if (hooksProperty && hooksValue?.type === "object" && !hooksValue.children?.length && generatedKey(text, hooksProperty)) text = removeNode(text, hooksProperty);
  return text;
}
