import { BRIDGE_INVENTORY_PATH, MAX_BRIDGE_INVENTORY_BYTES, TaskClosedError, taskClosedRefusal } from '@openscout/protocol';

const SAFE_RUNTIME_ERROR_CODES = new Set([
  'record_too_large',
  'invalid_cursor',
  'target_unroutable',
  'agent_not_found',
  'ambiguous_target',
  'channel_not_found',
]);

/** Status + optional allowlisted error code; raw transport details stay redacted. */
export class RuntimeHttpError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code ? `runtime request refused (${status}: ${code})` : `runtime request refused (${status})`);
  }
}

/** A bounded HTTP client. No stores, runtime paths, sockets or key discovery. */
export class RuntimeHttpClient {
  readonly origin: string;
  constructor(readonly options: { brokerUrl: string; fetch?: typeof fetch; proof?: (input: { method: string; path: string; body: string }) => Promise<Record<string, string>> }) {
    const u = new URL(options.brokerUrl);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error('broker URL must be an HTTP(S) origin without credentials');
    this.origin = u.origin;
  }
  async eventStream(signal: AbortSignal): Promise<Response> {
    const path = '/v1/events/stream';
    const proof = await this.options.proof?.({ method: 'GET', path, body: '' });
    const connect = new AbortController();const timer = setTimeout(() => connect.abort(), 20_000);
    try {
      const response = await (this.options.fetch ?? fetch)(new URL(path, this.origin), { headers: { accept: 'text/event-stream', ...proof }, signal: AbortSignal.any([signal, connect.signal]), redirect: 'error' });
      if (!response.ok) throw new Error('runtime event stream refused');
      return response;
    } finally { clearTimeout(timer); }
  }
  async request(path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
    const url = new URL(path, this.origin);
    if (path.length > 16 * 1024 || url.origin !== this.origin || !path.startsWith('/v1/') && path !== '/health') throw new Error('invalid runtime API path');
    const text = body === undefined ? '' : JSON.stringify(body), method = body === undefined ? 'GET' : 'POST';
    if (Buffer.byteLength(text) > 256 * 1024) throw new Error('runtime request exceeds size bound');
    const headers = { 'content-type': 'application/json', ...await this.options.proof?.({ method, path: url.pathname + url.search, body: text }) };
    const timeout = AbortSignal.timeout(20_000);
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await (this.options.fetch ?? fetch)(url, { method, headers, ...(body === undefined ? {} : { body: text }), signal: abort, redirect: 'error' });
    const reader = response.body?.getReader(); if (!reader) throw new Error('runtime returned no response');
    const maxBytes = path === BRIDGE_INVENTORY_PATH ? MAX_BRIDGE_INVENTORY_BYTES : 8 * 1024 * 1024;
    const chunks: Uint8Array[] = []; let bytes = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };abort.addEventListener('abort', cancel, { once: true });
    try {
      while (true) { abort.throwIfAborted();const part = await reader.read();abort.throwIfAborted();if (part.done) break;
        bytes += part.value.byteLength;if (bytes > maxBytes) throw new Error('runtime response exceeds size bound');chunks.push(part.value); }
    } finally { abort.removeEventListener('abort', cancel);void reader.cancel().catch(() => {}); }
    if (!response.ok) {
      const rawText = Buffer.concat(chunks).toString('utf8');
      let parsedBody: Record<string, unknown> | undefined;
      try {
        const candidate = JSON.parse(rawText);
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) parsedBody = candidate as Record<string, unknown>;
      } catch { /* Non-JSON failures stay redacted. */ }
      if (response.status === 409 && parsedBody) {
        const refusal = taskClosedRefusal(parsedBody);
        if (refusal) throw new TaskClosedError(refusal, refusal.reason === 'already_answered'
          ? 'task already has a final reply' : `task is already ${refusal.reason}`);
      }
      const rawCode = typeof parsedBody?.code === 'string'
        ? parsedBody.code
        : typeof (parsedBody?.error as Record<string, unknown> | undefined)?.code === 'string'
          ? String((parsedBody?.error as Record<string, unknown>).code)
          : typeof parsedBody?.error === 'string'
            ? parsedBody.error
            : undefined;
      const safeCode = rawCode && SAFE_RUNTIME_ERROR_CODES.has(rawCode) ? rawCode : undefined;
      throw new RuntimeHttpError(response.status, safeCode);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
}
