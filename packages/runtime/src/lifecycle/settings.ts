import { findNodeAtLocation, getNodeValue, parseTree, type Node, type ParseError } from "jsonc-parser";
import { insertJsonText as insert, removeJsonNode as removeNode } from "../settings-text.js";
import { claudeAdapter } from "./adapters/claude.js";
import type { LifecycleAdapter, LifecyclePoint } from "./types.js";

/** Only Claude Code takes the lifecycle wrapper; Antigravity forwards from its permission entry. */
export type SettingsHarness = "claude";
const marker = (name: string) => '"\\u' + name.charCodeAt(0).toString(16).padStart(4, "0") + name.slice(1) + '"';
function tree(text: string): Node {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length || root?.type !== "object") throw new Error("Harness settings must contain a valid JSON object");
  return root;
}
function nodeAt(text: string, path: (string | number)[]): Node | undefined { return findNodeAtLocation(tree(text), path); }
function ownCommand(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const hooks = (value as { hooks?: unknown }).hooks;
  return Array.isArray(hooks) && hooks.some(hook => hook && typeof hook === "object" && typeof hook.command === "string" && hook.command.includes("openscout-lifecycle.sh"));
}
function generatedKey(text: string, property: Node): boolean {
  const key = property.children?.[0];
  return Boolean(key && text.slice(key.offset, key.offset + key.length).startsWith('"\\u'));
}
function shellQuote(value: string): string { return "'" + value.replace(/'/g, "'\\''") + "'"; }
export function lifecycleHookCommand(wrapper: string, harness: SettingsHarness, point: string): string { return shellQuote(wrapper) + " " + harness + " " + point; }
const hookCommand = lifecycleHookCommand;

/** Scout lifecycle commands in Claude settings, by Claude hook point. */
export function lifecycleSettingsCommands(text: string): Record<string, string[]> {
  const root = tree(text);
  const out: Record<string, string[]> = {};
  const hooks = findNodeAtLocation(root, ["hooks"]);
  if (!hooks || hooks.type !== "object") return out;
  for (const property of hooks.children ?? []) {
    const name = getNodeValue(property.children![0]!) as string;
    const value = getNodeValue(property.children![1]!) as unknown;
    if (!Array.isArray(value)) continue;
    for (const group of value) {
      const handlers = group && typeof group === "object" ? (group as { hooks?: unknown }).hooks : undefined;
      if (!Array.isArray(handlers)) continue;
      for (const handler of handlers) {
        const command = handler && typeof handler === "object" ? (handler as { command?: unknown }).command : undefined;
        if (typeof command === "string" && command.includes("openscout-lifecycle.sh")) (out[name] ??= []).push(command);
      }
    }
  }
  return out;
}

/** A non-silent hook must use its harness-specific path, never the wrapper. */
export function assertSilentHookSafe(adapter: LifecycleAdapter, point: LifecyclePoint): void {
  if (adapter.silentSafe[point] !== true) throw new Error("A silent lifecycle hook is not safe for " + adapter.harness + " " + point);
}

/** Add only lifecycle-owned fragments; no other source bytes are rewritten. */
export function applyLifecycleSettings(text: string, harness: SettingsHarness, wrapper: string): string {
  tree(text);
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
