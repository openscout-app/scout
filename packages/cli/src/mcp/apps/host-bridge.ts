/**
 * The view side of the MCP Apps protocol for the Scout pages.
 *
 * A Scout page runs in a sandboxed iframe and talks to its host (Claude,
 * Codex, and other MCP Apps hosts) with JSON-RPC 2.0 messages over
 * `postMessage`. This module implements the part of
 * `@modelcontextprotocol/ext-apps` `App` that the pages use, with the same
 * messages on the wire: the `ui/initialize` handshake, tool input and tool
 * result notifications, host context changes, size changes, and requests to the
 * host (`tools/call`, `ui/message`, `ui/update-model-context`,
 * `ui/open-link`).
 *
 * The SDK's `App` validates every message with zod schemas from the MCP SDK.
 * That runtime is about 500 KB in every page. The host validates what it sends
 * and what it receives, so this bridge checks only the JSON-RPC envelope and
 * passes the payloads through, as the SDK's result schemas do.
 */

/** The MCP Apps protocol version that this bridge speaks (same as ext-apps 2.0.4). */
export const PROTOCOL_VERSION = "2026-01-26";

/** The MCP SDK default request timeout. */
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

const METHOD_NOT_FOUND = -32601;

type JsonObject = Record<string, unknown>;

export type HostTheme = "light" | "dark";

export type DisplayMode = "inline" | "fullscreen" | "pip";

export type HostStyleVariables = Record<string, string | undefined>;

export type HostContext = {
  theme?: HostTheme;
  styles?: { variables?: HostStyleVariables; css?: { fonts?: string } };
  displayMode?: DisplayMode;
  availableDisplayModes?: DisplayMode[];
  containerDimensions?: Record<string, number | undefined>;
  locale?: string;
  timeZone?: string;
  userAgent?: string;
  platform?: "web" | "desktop" | "mobile";
  [key: string]: unknown;
};

export type HostCapabilities = {
  openLinks?: JsonObject;
  downloadFile?: JsonObject;
  serverTools?: { listChanged?: boolean };
  serverResources?: { listChanged?: boolean };
  logging?: JsonObject;
  updateModelContext?: JsonObject;
  message?: JsonObject;
  [key: string]: unknown;
};

export type HostInfo = { name: string; version: string; [key: string]: unknown };

export type AppInfo = { name: string; version: string };

export type AppCapabilities = {
  experimental?: JsonObject;
  tools?: { listChanged?: boolean };
  availableDisplayModes?: DisplayMode[];
};

export type AppOptions = { autoResize?: boolean };

export type ContentBlock = { type: string; text?: string; [key: string]: unknown };

export type CallToolResult = {
  content: ContentBlock[];
  structuredContent?: JsonObject;
  isError?: boolean;
  _meta?: JsonObject;
  [key: string]: unknown;
};

export type CallToolParams = { name: string; arguments?: JsonObject; _meta?: JsonObject };

export type ToolInput = { arguments?: JsonObject };

export type ToolCancelled = { reason?: string };

export type HostResult = { isError?: boolean; [key: string]: unknown };

export type RequestOptions = {
  /** Milliseconds to wait for the response. Default 60 000. */
  timeout?: number;
  /** Asks the host for progress notifications on this request. */
  onprogress?: (progress: JsonObject) => void;
  /** Restarts the timeout when a progress notification arrives. */
  resetTimeoutOnProgress?: boolean;
  signal?: AbortSignal;
};

/** A JSON-RPC error response from the host. */
export class ProtocolError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.data = data;
  }
}

/** A failure on this side of the connection: timeout, abort, or closed connection. */
export class BridgeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SdkError";
    this.code = code;
  }
}

type Pending = {
  method: string;
  resolve: (result: unknown) => void;
  /** Fails the request without telling the host (the host already answered or left). */
  reject: (error: Error) => void;
  /** Fails the request and sends `notifications/cancelled` to the host. */
  cancel: (error: Error) => void;
  timeout: number;
  timer: ReturnType<typeof setTimeout>;
  resetTimeoutOnProgress: boolean;
  onprogress?: (progress: JsonObject) => void;
};

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Normalizes a result the way the MCP SDK result schemas do: the protocol
 * `resultType` field is removed, and a tool result without `content` gets an
 * empty list.
 */
function normalizeResult(method: string, result: unknown): unknown {
  if (!isObject(result)) return result;
  const next: JsonObject = { ...result };
  delete next.resultType;
  if (method === "tools/call" && next.content === undefined) next.content = [];
  return next;
}

function normalizeToolResult(params: unknown): CallToolResult {
  const result = isObject(params) ? { ...params } : {};
  if (result.content === undefined) result.content = [];
  return result as CallToolResult;
}

export class App {
  private readonly appInfo: AppInfo;
  private readonly appCapabilities: AppCapabilities;
  private readonly options: AppOptions;

  private hostCapabilities: HostCapabilities | undefined;
  private hostInfo: HostInfo | undefined;
  private hostContext: HostContext | undefined;

  private connected = false;
  private nextRequestId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listener = (event: MessageEvent) => this.receive(event);

  /** Called with the complete tool arguments once the host has them. */
  ontoolinput: ((params: ToolInput) => void) | undefined;
  /** Called with partial tool arguments while the model is still writing them. */
  ontoolinputpartial: ((params: ToolInput) => void) | undefined;
  /** Called with the tool result that this page was opened for. */
  ontoolresult: ((result: CallToolResult) => void) | undefined;
  /** Called when the host cancels the tool call. */
  ontoolcancelled: ((params: ToolCancelled) => void) | undefined;
  /** Called with only the fields of the host context that changed. */
  onhostcontextchanged: ((context: HostContext) => void) | undefined;

  constructor(appInfo: AppInfo, appCapabilities: AppCapabilities = {}, options: AppOptions = { autoResize: true }) {
    this.appInfo = appInfo;
    this.appCapabilities = appCapabilities;
    this.options = options;
  }

  getHostCapabilities(): HostCapabilities | undefined {
    return this.hostCapabilities;
  }

  getHostVersion(): HostInfo | undefined {
    return this.hostInfo;
  }

  getHostContext(): HostContext | undefined {
    return this.hostContext;
  }

  /**
   * Starts listening to the host and runs the `ui/initialize` handshake.
   * Set the event handlers before you call this method: the host can send the
   * tool input and the tool result immediately after the handshake.
   */
  async connect(): Promise<void> {
    if (this.connected) throw new Error("App is already connected. Call close() before connecting again.");
    this.connected = true;
    window.addEventListener("message", this.listener);
    try {
      const result = (await this.request({
        method: "ui/initialize",
        params: {
          appCapabilities: this.appCapabilities,
          appInfo: this.appInfo,
          protocolVersion: PROTOCOL_VERSION,
        },
      })) as { hostCapabilities?: HostCapabilities; hostInfo?: HostInfo; hostContext?: HostContext } | undefined;
      if (result === undefined) throw new Error(`Server sent invalid initialize result: ${result}`);
      this.hostCapabilities = result.hostCapabilities;
      this.hostInfo = result.hostInfo;
      this.hostContext = result.hostContext;
      this.notify("ui/notifications/initialized");
      if (this.options.autoResize) this.watchSize();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Stops listening and fails every request that is still waiting. */
  close(): void {
    if (!this.connected) return;
    this.connected = false;
    window.removeEventListener("message", this.listener);
    for (const request of [...this.pending.values()]) {
      request.reject(new BridgeError("CONNECTION_CLOSED", "Connection closed"));
    }
  }

  /** Calls a tool on this page's MCP server through the host. */
  callServerTool(params: CallToolParams, options?: RequestOptions): Promise<CallToolResult> {
    if (typeof params === "string") {
      throw new Error(
        `callServerTool() expects an object as its first argument, but received a string ("${params}"). Did you mean: callServerTool({ name: "${params}", arguments: { ... } })?`,
      );
    }
    return this.request(
      { method: "tools/call", params },
      undefined,
      { onprogress: () => {}, resetTimeoutOnProgress: true, ...options },
    ) as Promise<CallToolResult>;
  }

  /** Sends a user message to the conversation. */
  sendMessage(params: { role: "user"; content: ContentBlock[] }, options?: RequestOptions): Promise<HostResult> {
    return this.request({ method: "ui/message", params }, undefined, options) as Promise<HostResult>;
  }

  /** Adds content to the model's context for the next turns. */
  updateModelContext(
    params: { content?: ContentBlock[]; structuredContent?: JsonObject },
    options?: RequestOptions,
  ): Promise<JsonObject> {
    return this.request({ method: "ui/update-model-context", params }, undefined, options) as Promise<JsonObject>;
  }

  /** Asks the host to open a URL in its browser. */
  openLink(params: { url: string }, options?: RequestOptions): Promise<HostResult> {
    return this.request({ method: "ui/open-link", params }, undefined, options) as Promise<HostResult>;
  }

  /** Tells the host the size that the page needs. */
  sendSizeChanged(params: { width?: number; height?: number }): Promise<void> {
    this.notify("ui/notifications/size-changed", params);
    return Promise.resolve();
  }

  /**
   * Sends a JSON-RPC request to the host. The second argument is accepted for
   * compatibility with the SDK signature, which takes a result schema there;
   * the result is not validated.
   */
  request(
    request: { method: string; params?: JsonObject },
    _resultSchema?: unknown,
    options: RequestOptions = {},
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.connected) {
        reject(new Error("Not connected"));
        return;
      }
      const { signal } = options;
      if (signal?.aborted) {
        reject(new BridgeError("REQUEST_TIMEOUT", String(signal.reason)));
        return;
      }
      const id = this.nextRequestId++;
      let params = request.params;
      if (options.onprogress) {
        params = { ...params, _meta: { ...(params?._meta as JsonObject | undefined), progressToken: id } };
      }
      const timeout = options.timeout ?? DEFAULT_REQUEST_TIMEOUT_MS;
      const onAbort = () => entry.cancel(new BridgeError("REQUEST_TIMEOUT", String(signal?.reason)));
      const settle = () => {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const entry: Pending = {
        method: request.method,
        resolve: (result) => {
          settle();
          resolve(result);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
        cancel: (error) => {
          if (!this.pending.has(id)) return;
          settle();
          this.post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: String(error) } });
          reject(error);
        },
        timeout,
        timer: setTimeout(() => entry.cancel(new BridgeError("REQUEST_TIMEOUT", "Request timed out")), timeout),
        resetTimeoutOnProgress: options.resetTimeoutOnProgress ?? false,
        onprogress: options.onprogress,
      };
      this.pending.set(id, entry);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.post({ jsonrpc: "2.0", id, method: request.method, ...(params !== undefined && { params }) });
    });
  }

  private notify(method: string, params?: JsonObject): void {
    if (!this.connected) throw new BridgeError("NOT_CONNECTED", "Not connected");
    this.post({ jsonrpc: "2.0", method, ...(params !== undefined && { params }) });
  }

  private post(message: JsonObject): void {
    window.parent.postMessage(message, "*");
  }

  private receive(event: MessageEvent): void {
    // Only the host frame may talk to the page.
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!isObject(message) || message.jsonrpc !== "2.0") return;
    const id = message.id;
    const hasId = typeof id === "string" || typeof id === "number";
    if (hasId && ("result" in message || "error" in message)) {
      this.receiveResponse(message);
    } else if (typeof message.method === "string" && hasId) {
      this.receiveRequest(id, message.method, message.params);
    } else if (typeof message.method === "string" && !("id" in message)) {
      this.receiveNotification(message.method, message.params);
    } else {
      console.error("Failed to parse message", message);
    }
  }

  private receiveResponse(message: JsonObject): void {
    const id = Number(message.id);
    const request = this.pending.get(id);
    if (!request) {
      console.error(`Received a response for an unknown message ID: ${JSON.stringify(message)}`);
      return;
    }
    if ("result" in message) {
      request.resolve(normalizeResult(request.method, message.result));
      return;
    }
    const error = isObject(message.error) ? message.error : {};
    request.reject(
      new ProtocolError(
        typeof error.code === "number" ? error.code : 0,
        typeof error.message === "string" ? error.message : "Unknown error",
        error.data,
      ),
    );
  }

  private receiveRequest(id: string | number, method: string, _params: unknown): void {
    if (method === "ping") {
      this.post({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    // The pages register no request handlers, so every other request
    // (ui/resource-teardown, tools/call, tools/list) has none.
    this.post({ jsonrpc: "2.0", id, error: { code: METHOD_NOT_FOUND, message: "Method not found" } });
  }

  private receiveNotification(method: string, params: unknown): void {
    if (method === "notifications/progress") {
      this.receiveProgress(params);
      return;
    }
    // The SDK runs notification handlers after the current task; so does this.
    queueMicrotask(() => {
      try {
        this.dispatch(method, params);
      } catch (error) {
        console.error(`Uncaught error in notification handler: ${error}`);
      }
    });
  }

  private dispatch(method: string, params: unknown): void {
    switch (method) {
      case "ui/notifications/tool-input":
        this.ontoolinput?.((params ?? {}) as ToolInput);
        return;
      case "ui/notifications/tool-input-partial":
        this.ontoolinputpartial?.((params ?? {}) as ToolInput);
        return;
      case "ui/notifications/tool-result":
        this.ontoolresult?.(normalizeToolResult(params));
        return;
      case "ui/notifications/tool-cancelled":
        this.ontoolcancelled?.((params ?? {}) as ToolCancelled);
        return;
      case "ui/notifications/host-context-changed": {
        const changed = (isObject(params) ? params : {}) as HostContext;
        this.hostContext = { ...this.hostContext, ...changed };
        this.onhostcontextchanged?.(changed);
        return;
      }
      default:
        return;
    }
  }

  private receiveProgress(params: unknown): void {
    if (!isObject(params)) return;
    const { progressToken, ...progress } = params;
    const id = Number(progressToken);
    const request = this.pending.get(id);
    if (!request?.onprogress) {
      console.error(`Received a progress notification for an unknown token: ${JSON.stringify(params)}`);
      return;
    }
    if (request.resetTimeoutOnProgress) {
      clearTimeout(request.timer);
      request.timer = setTimeout(
        () => request.cancel(new BridgeError("REQUEST_TIMEOUT", "Request timed out")),
        request.timeout,
      );
    }
    request.onprogress(progress);
  }

  /** Reports the document size to the host whenever it changes (the SDK autoResize). */
  private watchSize(): void {
    let scheduled = false;
    let lastWidth = 0;
    let lastHeight = 0;
    const measure = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const root = document.documentElement;
        const previousHeight = root.style.height;
        root.style.height = "max-content";
        const height = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = previousHeight;
        const width = Math.ceil(window.innerWidth);
        if (width !== lastWidth || height !== lastHeight) {
          lastWidth = width;
          lastHeight = height;
          void this.sendSizeChanged({ width, height });
        }
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(document.documentElement);
    observer.observe(document.body);
  }
}

/** Sets the page theme from the host context. */
export function applyDocumentTheme(theme: HostTheme): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme;
}

/** Copies the host's style variables (`--color-*`, `--font-*`, …) onto the page. */
export function applyHostStyleVariables(
  variables: HostStyleVariables,
  root: HTMLElement = document.documentElement,
): void {
  for (const [name, value] of Object.entries(variables)) {
    if (value !== undefined) root.style.setProperty(name, value);
  }
}
