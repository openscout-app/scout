/** Runs a built card page with a stand-in MCP Apps host, and records what the page asks of it. */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

type ToolCall = { name: string; arguments?: Record<string, unknown> };
type Listener = (event: unknown) => void;
type HostMessage = { id: number } & (
  | { method: "ui/initialize" }
  | { method: "ui/open-link"; params: { url: string } }
  | { method: "ui/message"; params?: { content?: { text?: string }[] } }
  | { method: "tools/call"; params: ToolCall }
);

export interface CardPageHost {
  name?: string;
  ignoreLinks?: boolean;
  /** What the host says it can do. */
  capabilities?: Record<string, object>;
  /** Advance long polling intervals deterministically, without changing the process clock. */
  manualTimers?: boolean;
  /** Answers the page's tool calls. */
  callTool?: (call: ToolCall) => object | Promise<object>;
}

export async function openCardPage(file: string, host: CardPageHost = {}) {
  const page = readFileSync(new URL(`../html/${file}`, import.meta.url), "utf8");
  const script = page.match(/<script type="module">([\s\S]+?)<\/script>/u)?.[1];
  if (!script) throw new Error(`Missing card script in ${file}`);
  const calls: ToolCall[] = [], messages: string[] = [];
  const onRoot: Record<string, Listener[]> = {}, onDocument: Record<string, Listener[]> = {};
  let receive: Listener = () => { throw new Error("No card listener"); };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const pending = new Map<number, () => void>();
  let serial = 0;
  let html = "", redraws = 0, answered = 0;
  const root = { get innerHTML() { return html; }, set innerHTML(value: string) { html = value; redraws += 1; }, addEventListener: (type: string, listener: Listener) => { (onRoot[type] ??= []).push(listener); }, querySelector: () => null };
  const send = (message: object) => receive({ source: parent, data: { jsonrpc: "2.0", ...message } });
  const links: string[] = [], clipboard: string[] = [];
  const parent = {
    postMessage(message: HostMessage) {
      const answer = (result: object) => queueMicrotask(() => send({ id: message.id, result }));
      if (message.method === "ui/initialize") answer({
        hostInfo: host.name && { name: host.name, version: "1" },
        hostCapabilities: host.capabilities ?? { serverTools: {}, openLinks: {}, message: {} },
      });
      if (message.method === "ui/open-link") { links.push(message.params.url); if (!host.ignoreLinks) answer({}); }
      if (message.method === "ui/message") { messages.push(message.params?.content?.[0]?.text ?? ""); answer({}); }
      if (message.method === "tools/call") {
        calls.push({ name: message.params.name, arguments: message.params.arguments });
        void (async () => host.callTool?.(message.params) ?? { content: [] })().then(answer, (error: Error) =>
          send({ id: message.id, error: { code: -32000, message: error.message } })).finally(() => { answered += 1; });
      }
    },
  };
  const document = {
    documentElement: { dataset: {} as Record<string, string>, toggleAttribute() {}, style: { setProperty() {} }, setAttribute() {}, getBoundingClientRect: () => ({ height: 120 }) },
    hidden: false, activeElement: null, getElementById: () => root, querySelector: () => null,
    addEventListener: (type: string, listener: Listener) => { (onDocument[type] ??= []).push(listener); },
  };
  runInNewContext(script, {
    addEventListener() {}, innerWidth: 700, innerHeight: 200,
    window: { parent, innerWidth: 700, innerHeight: 200, matchMedia: () => ({ matches: true, addEventListener() {} }),
      addEventListener: (type: string, listener: Listener) => { if (type === "message") receive = listener; }, removeEventListener() {} },
    navigator: { clipboard: { async writeText(value: string) { clipboard.push(value); } } },
    document, URL, queueMicrotask, performance, CSS: { escape: String },
    clearTimeout: host.manualTimers ? (id: number) => pending.delete(id) : clearTimeout,
    setTimeout: (run: () => void, ms: number) => {
      if (host.manualTimers) { pending.set(++serial, run); return serial; }
      const timer = setTimeout(run, ms);
      timers.add(timer);
      return timer;
    },
    requestAnimationFrame: () => 0, ResizeObserver: class { observe() {} },
  });
  /** Wait for every requested tool response, including any follow-up call it triggered. */
  const settle = async (ms = host.manualTimers ? 0 : 15) => {
    do await Bun.sleep(ms); while (answered < calls.length);
  };
  await settle();
  const fire = async (type: string, target: Record<string, unknown>, extra: object = {}) => {
    const event = { target: { closest: () => null, ...target }, ...extra };
    for (const listener of onRoot[type] ?? []) listener(event);
    for (const listener of onDocument[type] ?? []) listener(event);
    await settle();
    return root.innerHTML;
  };
  return {
    calls, links, clipboard, messages, document, settle, fire,
    input(args: object) { send({ method: "ui/notifications/tool-input", params: { arguments: args } }); },
    async tick() {
      const scheduled = Array.from(pending.values());
      pending.clear();
      for (const run of scheduled) run();
      await settle();
      return root.innerHTML;
    },
    css: [...page.matchAll(/<style>([\s\S]+?)<\/style>/gu)].map(m => m[1]).join("\n"),
    html: () => root.innerHTML,
    redraws: () => redraws,
    /** The page as a reader sees it, without markup. */
    text: () => root.innerHTML.replace(/<svg[\s\S]*?<\/svg>/gu, "").replace(/<[^>]+>/gu, " ").replace(/&quot;/gu, "\"").replace(/&amp;/gu, "&").replace(/\s+/gu, " ").trim(),
    result: async (params: object) => { send({ method: "ui/notifications/tool-result", params }); await settle(); return root.innerHTML; },
    /** Presses a footer button, and refuses one the page does not offer. */
    press: async (id: string) => {
      const button = root.innerHTML.match(new RegExp(`<button[^>]*data-act="${id}"[^>]*>`, "u"))?.[0];
      if (!button) throw new Error(`The page has no "${id}" button.`);
      const target = { dataset: { act: id }, disabled: button.includes(" disabled") };
      return fire("click", { closest: (selector: string) => (selector === "[data-act]" ? target : null) });
    },
    row: (key: string) => fire("click", { closest: (selector: string) => (selector === "[data-key]" ? { dataset: { key } } : null) }),
    /** Changes a control that the page marked with `data-h`. */
    set: async (h: string, value: { value?: string; checked?: boolean }, type: "change" | "input" = "change") => {
      if (!root.innerHTML.includes(`data-h="${h}"`)) throw new Error(`The page has no "${h}" control.`);
      return fire(type, { dataset: { h }, value: h.slice(h.indexOf(":") + 1), ...value });
    },
    enter: (h: string) => fire("keydown", { dataset: { h } }, { key: "Enter" }),
    wake: () => fire("visibilitychange", {}),
    /** Stops the page's timers. */
    close: () => { pending.clear(); for (const timer of timers) clearTimeout(timer); document.hidden = true; },
  };
}
