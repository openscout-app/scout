/** Runs a built card page with a stand-in MCP Apps host, and records what the page asks of it. */
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

type ToolCall = { name: string; arguments?: Record<string, unknown> };
type Listener = (event: any) => void;

export interface CardPageHost {
  /** What the host says it can do. */
  capabilities?: Record<string, object>;
  /** Answers the page's tool calls. */
  callTool?: (call: ToolCall) => object | Promise<object>;
}

export async function openCardPage(file: string, host: CardPageHost = {}) {
  const page = readFileSync(new URL(`../html/${file}`, import.meta.url), "utf8");
  const script = page.match(/<script type="module">([\s\S]+?)<\/script>/u)![1]!;
  const calls: ToolCall[] = [], messages: string[] = [];
  const onRoot: Record<string, Listener> = {}, onDocument: Record<string, Listener[]> = {};
  let receive!: Listener;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let html = "", redraws = 0, answered = 0;
  const root = { get innerHTML() { return html; }, set innerHTML(value: string) { html = value; redraws += 1; }, addEventListener: (type: string, listener: Listener) => { onRoot[type] = listener; }, querySelector: () => null };
  const send = (message: object) => receive({ source: parent, data: { jsonrpc: "2.0", ...message } });
  const parent = {
    postMessage(message: any) {
      const answer = (result: object) => queueMicrotask(() => send({ id: message.id, result }));
      if (message.method === "ui/initialize") answer({ hostCapabilities: host.capabilities ?? { serverTools: {}, openLinks: {}, message: {} } });
      if (message.method === "ui/message") { messages.push(message.params?.content?.[0]?.text ?? ""); answer({}); }
      if (message.method === "tools/call") {
        calls.push({ name: message.params.name, arguments: message.params.arguments });
        void (async () => host.callTool?.(message.params) ?? { content: [] })().then(answer, (error: Error) =>
          send({ id: message.id, error: { code: -32000, message: error.message } })).finally(() => { answered += 1; });
      }
    },
  };
  const document = {
    documentElement: { style: { setProperty() {} }, setAttribute() {}, getBoundingClientRect: () => ({ height: 120 }) },
    hidden: false, activeElement: null, getElementById: () => root, querySelector: () => null,
    addEventListener: (type: string, listener: Listener) => { (onDocument[type] ??= []).push(listener); },
  };
  runInNewContext(script, {
    window: { parent, innerWidth: 700, innerHeight: 200, matchMedia: () => ({ matches: true, addEventListener() {} }),
      addEventListener: (type: string, listener: Listener) => { if (type === "message") receive = listener; }, removeEventListener() {} },
    document, URL, queueMicrotask, clearTimeout, performance, CSS: { escape: String },
    setTimeout: (run: () => void, ms: number) => { const timer = setTimeout(run, ms); timers.add(timer); return timer; },
    requestAnimationFrame: () => 0, ResizeObserver: class { observe() {} },
  });
  /** Waits a moment, then for every tool call the page has made. A slow machine takes longer, not a different path. */
  const settle = async (ms = 15) => {
    do await Bun.sleep(ms); while (answered < calls.length);
  };
  await settle();
  const fire = async (type: string, target: Record<string, unknown>, extra: object = {}) => {
    const event = { target: { closest: () => null, ...target }, ...extra };
    onRoot[type]?.(event);
    for (const listener of onDocument[type] ?? []) listener(event);
    await settle();
    return root.innerHTML;
  };
  return {
    calls, messages, document, settle,
    css: page.match(/<style>([\s\S]+?)<\/style>/u)![1]!,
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
    close: () => { for (const timer of timers) clearTimeout(timer); document.hidden = true; },
  };
}
