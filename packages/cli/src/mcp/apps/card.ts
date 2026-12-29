/**
 * Shared frame for every Scout MCP App card: header, up to five rows, and a
 * footer with build label and up to two actions.
 */
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type CallToolParams,
  type CallToolResult,
  type DisplayMode,
  type HostContext,
  type ToolInput,
} from "./host-bridge.ts";
import { esc, scoutMark } from "./ui-kit.ts";
import { openWorkLink } from "./work-link.ts";

export { esc };

/** Most rows a card lists before it says how many more there are. */
export const ROW_CAP = 5;
/** Most actions a card offers, counting every control in the footer. */
export const ACTION_CAP = 2;

export type Tone = "need" | "work" | "done" | "bad" | "idle" | "off";

export type BuildInfo = {
  channel: "live" | "dev";
  version: string;
  diskVersion?: string;
  stale?: boolean;
};

/** `_meta` keys the server adds to every result of a tool that shows a card. */
export const BUILD_META_KEY = "openscout/build";
export const WEB_META_KEY = "openscout/web";
export const RUNTIME_META_KEY = "openscout/runtime";

export type Row = {
  /** Set to make the row selectable; actions that need a row read `card.selected`. */
  key?: string;
  tone?: Tone;
  title: string;
  /** Plain-text parts joined with a middle dot. */
  meta?: Array<string | null | undefined | false>;
  /** One wrapped mono line under the title, such as what a session waits for. */
  detail?: string | null;
  age?: string | null;
};

export type Action = {
  id: string;
  label: string;
  primary?: boolean;
  /** Enabled only once the user selects a row. */
  needsSelection?: boolean;
  disabled?: boolean;
  run: () => unknown;
};

export type CardHandlers = {
  input?: (input: ToolInput) => void;
  result?: (result: CallToolResult) => void;
};

export function header(name: string, scope?: string | null, fresh?: string | null): string {
  return `<header class="c-hd">${scoutMark()}<span class="c-name">${esc(name)}</span>${
    scope ? `<span class="c-scope">· ${esc(scope)}</span>` : ""
  }${fresh ? `<span class="c-fresh">${esc(fresh)}</span>` : ""}</header>`;
}

export function group(label: string, count?: number): string {
  return `<div class="c-grp">${esc(label)}${count !== undefined ? ` <span>${count}</span>` : ""}</div>`;
}

export function rows(list: Row[], selected: string | null = null): string {
  return list
    .map((row) => {
      const meta = (row.meta ?? []).filter((part): part is string => typeof part === "string" && part.trim() !== "");
      const selectable = typeof row.key === "string" && row.key !== "";
      const attrs = selectable
        ? ` data-key="${esc(row.key)}" tabindex="0" role="button" aria-pressed="${row.key === selected}"`
        : "";
      return `<div class="c-row${row.detail ? " c-tall" : ""}${selectable ? " c-pick" : ""}${selectable && row.key === selected ? " sel" : ""}"${attrs}>`
        + `<span class="c-dot${row.tone ? ` ${row.tone}` : ""}"></span>`
        + `<div class="c-main"><div class="c-t">${esc(row.title)}</div>`
        + (meta.length ? `<div class="c-m">${meta.map(esc).join(" · ")}</div>` : "")
        + (row.detail ? `<div class="c-ask">${esc(row.detail)}</div>` : "")
        + `</div><span class="c-age">${esc(row.age ?? "")}</span></div>`;
    })
    .join("");
}

export function more(text: string): string {
  return text ? `<div class="c-more">${esc(text)}</div>` : "";
}

export function empty(title: string, detail?: string | null): string {
  return `<div class="c-empty"><b>${esc(title)}</b>${detail ? esc(detail) : ""}</div>`;
}

export function skeleton(count = 3): string {
  let out = "";
  for (let i = 0; i < count; i += 1) {
    out += `<div class="c-skrow"><span class="c-sk c-skdot"></span><span class="c-sk ${["l", "m", "s"][i % 3]}"></span><span class="c-sk c-skage"></span></div>`;
  }
  return `<div class="c-skel" aria-busy="true" aria-label="Loading">${out}</div>`;
}

/** Compact age: 45s, 12m, 3h, 2d. */
export function age(ms: number | null | undefined, now = Date.now()): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 45) return "now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86_400)}d`;
}

export function clock(ms = Date.now()): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/** Recover IDs from text when a host PostToolUse hook strips structuredContent. */
export function recoverStrippedStructuredContent(result: CallToolResult | null | undefined): Record<string, unknown> | null {
  if (!result || (result.structuredContent && Object.keys(result.structuredContent).length)) return null;
  const text = resultText(result, 2000);
  const flightId = /\b(flt[_-][\w.-]+)\b/.exec(text)?.[1];
  const workId = /\b(wrk[_-][\w.-]+)\b/.exec(text)?.[1];
  const show = /\b(https?:\/\/[^\s<>)"']+\/show\/([\da-f-]{36}))\b/i.exec(text);
  if (!flightId && !workId && !show) return null;
  const out: Record<string, unknown> = { recoveredFromText: true };
  if (flightId) out.flightId = flightId;
  if (workId) out.workId = workId;
  if (show) {
    out.url = show[1];
    out.id = show[2];
  }
  return out;
}

/** First text block of a tool result, trimmed and bounded. */
export function resultText(result: CallToolResult | null | undefined, max = 400): string {
  const text = result?.content?.find((block) => block?.type === "text")?.text;
  return typeof text === "string" ? text.trim().slice(0, max) : "";
}

export function readBuild(result: CallToolResult | null | undefined): BuildInfo | null {
  const raw = (result?._meta as Record<string, unknown> | undefined)?.[BUILD_META_KEY] as
    | { channel?: unknown; version?: unknown; diskVersion?: unknown; stale?: unknown }
    | undefined;
  if (!raw || (raw.channel !== "live" && raw.channel !== "dev") || typeof raw.version !== "string") return null;
  const diskVersion = typeof raw.diskVersion === "string" && raw.diskVersion.trim()
    ? raw.diskVersion.trim().slice(0, 40)
    : undefined;
  const stale = raw.stale === true && Boolean(diskVersion && diskVersion !== raw.version);
  return {
    channel: raw.channel,
    version: raw.version.slice(0, 40),
    ...(stale ? { diskVersion, stale: true } : {}),
  };
}

/** The Scout web origin this server's links open, or null when links are off. */
export function readWeb(result: CallToolResult | null | undefined): string | null {
  const raw = (result?._meta as Record<string, unknown> | undefined)?.[WEB_META_KEY];
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function runtimeUnavailable(result: CallToolResult | null | undefined): boolean {
  return (result?._meta as Record<string, unknown> | undefined)?.[RUNTIME_META_KEY] === "unavailable";
}

export const INSTALL_COMMANDS = "bun add -g @openscout/scout && scout setup";

/**
 * One card mounted in `#app`. Pages pass a draw function that returns the
 * card's HTML, and call `render()` after their state changes.
 */
export class Card {
  readonly app: App;
  selected: string | null = null;
  build: BuildInfo | null = null;
  /** Scout web origin from the last result; links are hidden without it. */
  web: string | null = null;
  /** Current host display mode (`inline` by default; `fullscreen` when expanded by host). */
  displayMode: DisplayMode = "inline";
  private readonly root: HTMLElement;
  private readonly actions = new Map<string, Action>();
  linkFallback: string | null = null;
  private hostTheme = false;
  onSelect: ((key: string | null) => void) | null = null;

  constructor(
    readonly name: string,
    private readonly draw: (card: Card) => string,
  ) {
    this.app = new App({ name: `Scout ${name}`, version: "1.0.0" }, {});
    this.root = document.getElementById("app") ?? document.body;
    this.root.addEventListener("click", (event) => this.click(event));
    this.root.addEventListener("keydown", (event) => this.key(event));
  }

  start(handlers: CardHandlers): void {
    this.app.ontoolinput = (input) => handlers.input?.(input);
    this.app.ontoolresult = (result) => {
      this.build = readBuild(result) ?? this.build;
      this.web = readWeb(result) ?? this.web;
      const sc = recoverStrippedStructuredContent(result);
      handlers.result?.(sc ? { ...result, structuredContent: sc } : result);
    };
    this.app.onhostcontextchanged = (context) => this.applyContext(context);
    document.addEventListener?.("securitypolicyviolation", (e: SecurityPolicyViolationEvent) => {
      const uri = e?.blockedURI?.trim() ?? "";
      if (/^https?:\/\//.test(uri) && !this.linkFallback) {
        this.linkFallback = uri;
        this.render();
      }
    });
    const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
    const follow = () => {
      if (!this.hostTheme) applyDocumentTheme(scheme?.matches ? "dark" : "light");
    };
    follow();
    scheme?.addEventListener?.("change", follow);
    this.render();
    void this.app.connect().then(() => {
      const context = this.app.getHostContext();
      if (context) this.applyContext(context);
      this.render();
    }).catch(() => this.render());
  }

  private applyContext(context: HostContext): void {
    if (context.theme) {
      this.hostTheme = true;
      applyDocumentTheme(context.theme);
    }
    if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
    if (context.displayMode && context.displayMode !== this.displayMode) {
      this.displayMode = context.displayMode;
      this.render();
    }
  }

  render(): void {
    this.actions.clear();
    this.root.innerHTML = `<div class="card">${this.draw(this)}</div>`;
  }

  can(capability: "links" | "tools" | "message"): boolean {
    const caps = this.app.getHostCapabilities();
    if (capability === "links") return Boolean(caps?.openLinks);
    if (capability === "tools") return Boolean(caps?.serverTools);
    return Boolean(caps?.message);
  }

  /** The footer: note and stale/dev build label on the left, at most two actions on the right. */
  footer(note: string | null, actions: Array<Action | null | false | undefined>): string {
    const shown = actions.filter((action): action is Action => Boolean(action)).slice(0, ACTION_CAP);
    for (const action of shown) this.actions.set(action.id, action);
    const showBuild = Boolean(this.build && (this.build.stale || this.build.channel === "dev"));
    const buildLabelText = showBuild && this.build
      ? this.build.stale && this.build.diskVersion
        ? `${this.build.version} → ${this.build.diskVersion}`
        : `dev · ${this.build.version}`
      : "";
    const buildTitle = this.build?.stale && this.build.diskVersion
      ? `Scout MCP server is on ${this.build.version}; ${this.build.diskVersion} is installed on disk`
      : "Scout build";
    const label = buildLabelText
      ? `<span class="c-build${this.build?.stale ? " stale" : ""}" title="${esc(buildTitle)}">${esc(buildLabelText)}</span>`
      : "";
    const buttons = shown
      .map((action) => {
        const off = action.disabled || (action.needsSelection && !this.selected);
        return `<button type="button" class="c-btn${action.primary ? " pri" : ""}" data-act="${esc(action.id)}"${off ? " disabled" : ""}>${esc(action.label)}</button>`;
      })
      .join("");
    const fallback = this.linkFallback
      ? `<div class="c-link-fallback">Open this link in a browser: <span class="c-sel">${esc(this.linkFallback)}</span></div>`
      : "";
    if (!note && !label && !buttons) return fallback;
    return `<footer class="c-ft"><span class="c-note">${note ? `<span>${esc(note)}</span>` : ""}${label}</span>${buttons ? `<span class="c-acts">${buttons}</span>` : ""}</footer>${fallback}`;
  }

  /** A Scout web page on this server's instance, or null when links are off. */
  page(path: string): string | null {
    return this.web ? `${this.web}${path.startsWith("/") ? path : `/${path}`}` : null;
  }

  /** Whether a link action can do anything: the host opens links or the card shows the URL. */
  linkable(url: string | null | undefined): url is string {
    return typeof url === "string" && url !== "";
  }

  async open(url: string | URL | null | undefined): Promise<void> {
    if (!url) return;
    const href = typeof url === "string" ? url : url.href;
    let parsed: URL | null = null;
    try {
      parsed = new URL(href);
    } catch {
      parsed = null;
    }
    if (parsed && /^\/work\/[^/]+$/u.test(parsed.pathname)) {
      // Work pages go through the Codex loopback workaround when it applies.
      if ((await openWorkLink(this.app, parsed)) === "opened") return;
    } else if (this.can("links")) {
      try {
        const result = await this.app.openLink({ url: href });
        if (!result?.isError) return;
      } catch {
        // Fall through to the copyable link.
      }
    }
    this.linkFallback = href;
    this.render();
  }

  /** Sends the user's message to the chat. Only call from a click or key handler. */
  async say(text: string): Promise<boolean> {
    if (!this.can("message")) return false;
    try {
      const result = await this.app.sendMessage({ role: "user", content: [{ type: "text", text }] });
      return !result?.isError;
    } catch {
      return false;
    }
  }

  async call(params: CallToolParams): Promise<CallToolResult> {
    return this.app.callServerTool(params);
  }

  async copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // The command stays visible and selectable.
    }
  }

  private select(key: string | null): void {
    this.selected = key;
    this.onSelect?.(key);
    this.render();
  }

  private click(event: Event): void {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLElement>("[data-act]");
    if (button) {
      const action = this.actions.get(button.dataset.act ?? "");
      if (action && !(button as HTMLButtonElement).disabled) void action.run();
      return;
    }
    const row = target?.closest<HTMLElement>("[data-key]");
    if (row) this.select(row.dataset.key === this.selected ? null : row.dataset.key ?? null);
  }

  private key(event: KeyboardEvent): void {
    if (event.key !== "Enter" && event.key !== " ") return;
    const row = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-key]");
    if (!row) return;
    event.preventDefault();
    this.select(row.dataset.key === this.selected ? null : row.dataset.key ?? null);
    this.root.querySelector<HTMLElement>(`[data-key="${CSS.escape(row.dataset.key ?? "")}"]`)?.focus();
  }
}

/** The state a card shows when the Scout runtime does not answer. */
export function noRuntime(card: Card, what: string): string {
  return header(card.name, "this machine")
    + `<div class="c-empty"><b>Scout isn't running on this machine.</b>${esc(what)} needs the Scout runtime. Install it once, then start it:</div>`
    + `<div class="c-cmd c-sel">${esc(INSTALL_COMMANDS)}</div>`
    + card.footer(null, [
      { id: "copy-install", label: "Copy commands", run: () => card.copy(INSTALL_COMMANDS) },
      { id: "setup", label: "Set up Scout", primary: true, run: () => card.say("Help me set up Scout on this machine.") },
    ]);
}
