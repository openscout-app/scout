import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";

import { certificateDnsName, tlsSpkiFingerprintFromCertificateDer } from "./node-tls-wire.js";
import {
  allowClassical,
  meshTlsEcdhCurve,
  meshTlsMinVersion,
  PeerNotPostQuantumError,
  recordPostQuantumRefusal,
} from "./post-quantum-policy.js";

/**
 * Mesh trust cone P1.5 §11.4: the client-side pinned TLS path for peer calls.
 *
 * The pin is SHA-256 of the peer certificate's SubjectPublicKeyInfo DER — not
 * of the certificate — so routine cert re-issuance from a retained key never
 * moves it (§11.7). A connection is only handed to the HTTP client once the
 * served key matches the pin; a mismatch or missing peer certificate is a
 * typed `PeerTlsPinError`. Transport failures before a certificate arrives
 * remain distinct so another pinned route can be tried; neither permits plaintext.
 *
 * ## Runtime split (observed, not assumed — §11.4's Bun caveat is real)
 *
 * The deployed broker runs under Bun (`#!/usr/bin/env bun`), so both runtimes
 * are supported and each is validated on the runtime it serves:
 *
 * - **Node** — the §11.4 canonical shape: a `https.Agent` whose
 *   `createConnection` opens `tls.connect`, waits for `secureConnect`, reads
 *   `socket.getPeerCertificate().raw`, checks the pin, and only then hands the
 *   *same* socket to the HTTP client. One connection, no window.
 *
 * - **Bun** — `node:tls` client sockets are non-functional for this purpose:
 *   `getPeerCertificate()` returns `{}` and `getPeerX509Certificate()`
 *   `undefined` on a fully established connection, `getProtocol()` returns
 *   null, no application data flows over the socket, and `node:https` ignores
 *   a custom agent's `createConnection` (ECONNREFUSED). `fetch`'s
 *   `tls.checkServerIdentity` hook is never invoked at all — exactly the
 *   unreliability §11.4 refuses to depend on. What Bun *does* expose is
 *   `Bun.connect`'s TLS socket, whose `getPeerCertificate()` carries a real
 *   `raw` DER, and `fetch`'s `tls.ca`, which strictly enforces the supplied
 *   trust anchor (a server presenting any other certificate is refused).
 *
 *   So the Bun path is §11.4's documented fallback in anchor form: probe the
 *   peer with `Bun.connect`, check the pin against the observed certificate,
 *   then issue the request with that *exact* certificate as the sole trust
 *   anchor. The request handshake is therefore validated against the pinned
 *   key by Bun's TLS stack itself rather than by application code after the
 *   fact — there is no time-of-check/time-of-use window, because a server
 *   that does not hold the pinned private key cannot complete the request
 *   handshake at all.
 *
 * Hostname verification is disabled on both paths: certificates are
 * self-signed with informational SANs and peers are usually reached by IP.
 * The peer's identity is its keyId (verified from the signed card) and its
 * TLS key (this pin) — never a DNS name. Redirects are never followed.
 *
 * ## Connection reuse on Bun
 *
 * Bun keeps a TLS connection open for the next request only when the request
 * passes no `checkServerIdentity`. So a read names the DNS entry of the pinned
 * certificate as `serverName`, and Bun's own name check passes against that
 * same certificate. The trust anchor does not change. Bun keeps a separate
 * pool per anchor and name, so a request never gets a connection that was
 * opened under another pin or by the unverified card probe.
 *
 * Only GET and HEAD reuse a connection. Bun repeats them by itself when the
 * peer has just closed an idle one. A send would fail there instead, so every
 * send still opens its own connection.
 */

/** Validated connections are cached per {origin, expectedKeyId, pin}. */
export const PINNED_SESSION_TTL_MS = 5 * 60 * 1_000;
export const PINNED_CONNECT_TIMEOUT_MS = 2_500;
export const PINNED_RESPONSE_TIMEOUT_MS = 10_000;

/**
 * The peer's served TLS key does not match the pin (or no peer certificate
 * could be obtained). Sibling of `PeerCardVerificationError`: fail closed.
 */
export class PeerTlsPinError extends Error {
  override readonly name = "PeerTlsPinError";
  constructor(
    message: string,
    readonly origin: string,
    readonly expectedFingerprint: string,
    readonly observedFingerprint?: string,
  ) {
    super(message);
  }
}

/** Transport failure without evidence of a certificate or pin mismatch. */
export class PeerTransportError extends Error {
  override readonly name: string = "PeerTransportError";
}
export class PeerTimeoutError extends PeerTransportError {
  override readonly name = "PeerTimeoutError";
  constructor(readonly phase: "connect" | "response") { super(`peer ${phase} timed out`); }
}

/** Retain the public connection-error subtype for existing callers. */
export class PeerTlsConnectionError extends PeerTransportError {
  override readonly name = "PeerTlsConnectionError";
  constructor(readonly origin: string, cause: unknown) {
    super(`TLS connection to ${origin} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export type PinnedPeer = {
  /** 64 lowercase hex: SHA-256 of the peer's SubjectPublicKeyInfo DER */
  spkiFingerprint: string;
  /** the identity keyId this channel is bound to; part of the session key */
  expectedKeyId?: string;
};

export class PeerResponseTooLargeError extends Error {
  override readonly name = "PeerResponseTooLargeError";
  constructor() { super("Peer response exceeds configured byte limit"); }
}

export type PinnedHttpsClientDeps = {
  /** Cap Node's buffered transport; Bun streaming consumers also enforce their own cap. */
  maxResponseBytes?: number;
  now?: () => number;
  sessionTtlMs?: number;
  connectTimeoutMs?: number;
  /** Time to response headers only; a streaming body keeps the caller's signal. */
  responseTimeoutMs?: number;
  /** test seam: fires once per TLS handshake that actually reaches the peer */
  onHandshake?: (origin: string) => void;
};

export type PinnedHttpsRequestInit = RequestInit & {
  /** Per-request time-to-headers budget in ms; defaults to the client's responseTimeoutMs. */
  responseTimeoutMs?: number;
};

export type PinnedHttpsClient = {
  /** Fetch over a connection whose served TLS key matches `peer.spkiFingerprint`. */
  fetch(url: string, peer: PinnedPeer, init?: PinnedHttpsRequestInit): Promise<Response>;
  /**
   * Fetch an `https:` URL with chain validation disabled — for the signed node
   * card probe of a peer we hold **no** pin for yet (§11.4 resolution order 2,
   * and the same reasoning that makes pre-pin enrollment safe): the card is
   * authenticated by its Ed25519 signature and its keyId, not by the channel,
   * and every mesh certificate is self-signed so no chain can validate. The
   * pin the card attests then governs every subsequent request, so a MITM that
   * relays a genuine card cannot complete the pinned handshake that follows.
   *
   * Never used for a peer that already has a pin — that peer's card probe goes
   * over `fetch` above.
   */
  probeFetch(url: string, init?: PinnedHttpsRequestInit): Promise<Response>;
  /** Drop cached sessions for an origin (all pins) — used by pin-mismatch recovery. */
  invalidate(origin: string): void;
  close(): void;
};

/** A peer certificate that matched its pin, and its DNS name when it has exactly one. */
type BunAnchor = { certificatePem: string; dnsName: string | null };

const RUNTIME_IS_BUN = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

function sessionKey(origin: string, peer: PinnedPeer): string {
  return `${origin}\u0000${peer.expectedKeyId ?? ""}\u0000${peer.spkiFingerprint}`;
}

function dialHostname(url: URL): string {
  return url.hostname.startsWith("[") ? url.hostname : url.hostname.replace(/\.+$/, "");
}

function dialUrl(url: URL): URL {
  const cleanHost = dialHostname(url);
  if (!cleanHost || cleanHost === url.hostname) return url;
  const copy = new URL(url.toString());
  copy.hostname = cleanHost;
  return copy;
}

function originOf(url: URL): string {
  const normalized = dialUrl(url);
  return `${normalized.protocol}//${normalized.host}`;
}

function defaultPort(url: URL): number {
  return url.port ? Number(url.port) : 443;
}

function certificateDerToPem(der: Buffer): string {
  const body = der.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "");
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  const code = "code" in error ? error.code : undefined;
  // Node errno values and Bun's fetch equivalents. Unknown TLS failures stay
  // fail-closed; a dial refusal/timeout is not evidence that the pin changed.
  return typeof code === "string" && [
    "ECONNREFUSED", "ConnectionRefused", "ECONNRESET", "ConnectionReset",
    "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ENOTFOUND",
  ].includes(code);
}

function requestBodyBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(body));
  }
  throw new TypeError("pinned peer requests accept only string/Buffer/TypedArray bodies");
}

export function createPinnedHttpsClient(deps: PinnedHttpsClientDeps = {}): PinnedHttpsClient {
  const now = deps.now ?? (() => Date.now());
  const sessionTtlMs = deps.sessionTtlMs ?? PINNED_SESSION_TTL_MS;
  const connectTimeoutMs = deps.connectTimeoutMs ?? PINNED_CONNECT_TIMEOUT_MS;
  const responseTimeoutMs = deps.responseTimeoutMs ?? PINNED_RESPONSE_TIMEOUT_MS;

  /** Bun path: the verified peer certificate, reused as the trust anchor. */
  const bunSessions = new Map<string, BunAnchor & { expiresAt: number }>();
  /** Node path: keep-alive agents whose connector enforces the pin. */
  const nodeAgents = new Map<string, { agent: HttpsAgent; expiresAt: number }>();

  function dropSessions(origin: string): void {
    const prefix = `${origin}\u0000`;
    for (const key of [...bunSessions.keys()]) {
      if (key.startsWith(prefix)) {
        bunSessions.delete(key);
      }
    }
    for (const [key, entry] of [...nodeAgents.entries()]) {
      if (key.startsWith(prefix)) {
        entry.agent.destroy();
        nodeAgents.delete(key);
      }
    }
  }

  /**
   * Bun: open a TLS connection and read the peer's certificate DER. The chain
   * is deliberately not validated here (`rejectUnauthorized: false`) — the pin
   * is the authority, and every peer certificate is self-signed.
   */
  async function bunPeerCertificateDer(host: string, port: number, origin: string, peer: PinnedPeer | undefined, signal?: AbortSignal | null): Promise<Buffer> {
    return await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      let socket: Bun.Socket | undefined;
      const onAbort = (): void => finish({ error: signal?.reason ?? new DOMException("The operation was aborted.", "AbortError") });
      const finish = (result: { der?: Buffer; error?: unknown }): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        socket?.terminate();
        if (result.der) {
          resolve(result.der);
        } else {
          reject(result.error ?? new Error("TLS handshake produced no peer certificate"));
        }
      };
      const timer = setTimeout(
        () => finish({ error: new PeerTimeoutError("connect") }),
        connectTimeoutMs,
      );
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      Bun.connect({
        hostname: host,
        port,
        tls: { rejectUnauthorized: false, ecdhCurve: meshTlsEcdhCurve() } as Bun.TLSOptions,
        socket: {
          open: (opened) => { socket = opened; if (settled) opened.terminate(); },
          data: () => {},
          handshake: (socket, success, authorizationError) => {
            // `success`/`authorizationError` report chain validation, which is
            // always "self signed certificate" here and is not what authorizes
            // the peer. The served key is. When no certificate arrived at all
            // and the handshake failed under strict PQ TLS, the peer likely
            // could not negotiate TLS 1.3 X25519MLKEM768.
            deps.onHandshake?.(origin);
            let der: Buffer | undefined;
            try {
              const raw = socket.getPeerCertificate()?.raw;
              der = raw ? Buffer.from(raw) : undefined;
            } catch {
              der = undefined;
            }
            if (der) {
              finish({ der });
              return;
            }
            if (!success && !authorizationError && !allowClassical("mesh-tls")) {
              const pqError = new PeerNotPostQuantumError({
                channel: "mesh-tls",
                peer: origin,
                reason: "it could not negotiate TLS 1.3 X25519MLKEM768",
              });
              recordPostQuantumRefusal(pqError, now());
              finish({ error: pqError });
              return;
            }
            finish({
              error: new PeerTlsPinError(
                `peer ${origin} presented no TLS certificate; refusing to send`,
                origin,
                peer?.spkiFingerprint ?? "",
              ),
            });
          },
          error: (_socket, error) => finish({ error }),
          close: () => finish({ error: new Error(`connection to ${origin} closed before the TLS handshake`) }),
        },
      }).then((connected) => {
        socket = connected;
        if (settled) connected.terminate();
      }).catch((error: unknown) => finish({ error }));
    });
  }

  async function bunAnchor(url: URL, peer: PinnedPeer, signal?: AbortSignal | null): Promise<BunAnchor> {
    const origin = originOf(url);
    const key = sessionKey(origin, peer);
    const cached = bunSessions.get(key);
    if (cached && cached.expiresAt > now()) {
      return cached;
    }
    bunSessions.delete(key);

    let der: Buffer;
    try {
      der = await bunPeerCertificateDer(dialHostname(url), defaultPort(url), origin, peer, signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof PeerTlsPinError || error instanceof PeerTimeoutError || error instanceof PeerNotPostQuantumError) throw error;
      throw new PeerTlsConnectionError(origin, error);
    }

    const observed = tlsSpkiFingerprintFromCertificateDer(der);
    if (observed !== peer.spkiFingerprint) {
      throw new PeerTlsPinError(
        `peer ${origin} served TLS key ${observed} but ${peer.spkiFingerprint} is pinned; refusing to send`,
        origin,
        peer.spkiFingerprint,
        observed,
      );
    }
    const anchor = { certificatePem: certificateDerToPem(der), dnsName: certificateDnsName(der), expiresAt: now() + sessionTtlMs };
    bunSessions.set(key, anchor);
    return anchor;
  }

  function effectiveResponseTimeoutMs(init: PinnedHttpsRequestInit): number {
    return typeof init.responseTimeoutMs === "number"
      && Number.isFinite(init.responseTimeoutMs)
      && init.responseTimeoutMs > 0
      ? Math.floor(init.responseTimeoutMs)
      : responseTimeoutMs;
  }

  async function bunFetch(url: URL, peer: PinnedPeer, init: PinnedHttpsRequestInit): Promise<Response> {
    const origin = originOf(url);
    const { responseTimeoutMs: _requestTimeoutMs, ...fetchInit } = init;
    fetchInit.signal?.throwIfAborted();
    const anchor = await bunAnchor(url, peer, fetchInit.signal);
    const method = (fetchInit.method ?? "GET").toUpperCase();
    const reusable = anchor.dnsName !== null && (method === "GET" || method === "HEAD");
    const tls = {
      // The pinned certificate is the *only* trust anchor for this request,
      // so Bun's own handshake refuses any server that cannot prove the
      // pinned key. The address the peer was reached at is never verified
      // (§11.4): a read checks the certificate's own name, which lets Bun
      // reuse the connection, and a send checks no name.
      ca: anchor.certificatePem,
      ...(reusable ? { serverName: anchor.dnsName } : { checkServerIdentity: () => undefined }),
      // Hybrid ML-KEM-768 key exchange only (post-quantum-policy.ts).
      // Bun's fetch honours ecdhCurve; its types do not list it yet.
      ecdhCurve: meshTlsEcdhCurve(),
    };
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new PeerTimeoutError("response")), effectiveResponseTimeoutMs(init));
    try {
      return await fetch(dialUrl(url), {
        ...fetchInit,
        signal: AbortSignal.any([timeout.signal, ...(fetchInit.signal ? [fetchInit.signal] : [])]),
        redirect: fetchInit.redirect ?? "error",
        tls: tls as BunFetchRequestInit["tls"],
      } satisfies BunFetchRequestInit);
    } catch (error) {
      dropSessions(origin);
      if (init.signal?.aborted) throw init.signal.reason;
      if (timeout.signal.aborted) throw timeout.signal.reason;
      if (isConnectionFailure(error)) throw new PeerTlsConnectionError(origin, error);
      // Certificate validation and unknown TLS errors still fail closed. The
      // cached anchor never permits a changed TLS key or an unpinned retry.
      throw new PeerTlsPinError(
        `pinned request to ${origin} failed against the pinned TLS key: ${(error as Error).message ?? String(error)}`,
        origin,
        peer.spkiFingerprint,
      );
    } finally { clearTimeout(timer); } // Headers only: never buffer or time an SSE body.
  }

  /**
   * Node: §11.4's canonical connector. `createConnection` opens the TLS socket,
   * checks the pin on `secureConnect`, and only then hands that same socket to
   * the HTTP client — `checkServerIdentity` under `rejectUnauthorized: false`
   * is deliberately not used, because Node may skip it for certificates that
   * fail CA validation, which is every certificate here.
   */
  function nodePinnedAgent(origin: string, peer: PinnedPeer): HttpsAgent {
    const key = sessionKey(origin, peer);
    const cached = nodeAgents.get(key);
    if (cached && cached.expiresAt > now()) {
      return cached.agent;
    }
    cached?.agent.destroy();
    nodeAgents.delete(key);

    const agent = new HttpsAgent({ keepAlive: true, maxSockets: 4 });
    // Returns nothing on purpose: `http.Agent.createSocket` treats a returned
    // socket as immediately ready (`if (newSocket) oncreate(null, newSocket)`),
    // which would hand the connection to the HTTP client *before* the pin is
    // checked and swallow the later refusal. The socket is delivered only
    // through `callback`, after `secureConnect` proves the pinned key.
    const createConnection = (
      options: ConnectionOptions,
      callback: (error: Error | null, socket?: Socket) => void,
    ): void => {
      const socket = tlsConnect({
        ...options,
        servername: undefined,
        rejectUnauthorized: false,
        minVersion: meshTlsMinVersion(),
        ecdhCurve: meshTlsEcdhCurve(),
        ALPNProtocols: ["http/1.1"],
      });
      let finished = false;
      const finish = (error: Error | null, connected?: Socket) => {
        if (finished) return;
        finished = true; clearTimeout(timer); callback(error, connected);
      };
      const timer = setTimeout(() => { finish(new PeerTimeoutError("connect")); socket.destroy(); }, connectTimeoutMs);
      socket.once("secureConnect", () => {
        deps.onHandshake?.(origin);
        const raw = socket.getPeerCertificate(false)?.raw;
        if (!raw) {
          socket.destroy();
          finish(new PeerTlsPinError(
            `peer ${origin} presented no TLS certificate; refusing to send`,
            origin,
            peer.spkiFingerprint,
          ));
          return;
        }
        const observed = tlsSpkiFingerprintFromCertificateDer(Buffer.from(raw));
        if (observed !== peer.spkiFingerprint) {
          socket.destroy();
          dropSessions(origin);
          finish(new PeerTlsPinError(
            `peer ${origin} served TLS key ${observed} but ${peer.spkiFingerprint} is pinned; refusing to send`,
            origin,
            peer.spkiFingerprint,
            observed,
          ));
          return;
        }
        finish(null, socket);
      });
      socket.once("error", (error: Error) => finish(new PeerTlsConnectionError(origin, error)));
    };
    (agent as unknown as { createConnection: typeof createConnection }).createConnection = createConnection;
    nodeAgents.set(key, { agent, expiresAt: now() + sessionTtlMs });
    return agent;
  }

  async function nodeFetch(
    url: URL,
    init: PinnedHttpsRequestInit,
    transport: { agent?: HttpsAgent; rejectUnauthorized?: boolean },
  ): Promise<Response> {
    const requestResponseTimeoutMs = effectiveResponseTimeoutMs(init);
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    const body = requestBodyBuffer(init.body);
    if (body && !headers.has("content-length")) {
      headers.set("content-length", String(body.byteLength));
    }
    const outgoing: Record<string, string> = {};
    headers.forEach((value, name) => {
      outgoing[name] = value;
    });

    return await new Promise<Response>((resolve, reject) => {
      const request = httpsRequest(
        {
          host: dialHostname(url),
          port: defaultPort(url),
          path: `${url.pathname}${url.search}`,
          method: (init.method ?? "GET").toUpperCase(),
          headers: outgoing,
          agent: transport.agent,
          rejectUnauthorized: transport.rejectUnauthorized ?? false,
          // Ignored when `agent` supplies the socket (the pinned connector sets
          // its own); applies to the unpinned card probe.
          minVersion: meshTlsMinVersion(),
          ecdhCurve: meshTlsEcdhCurve(),
          // https.request never follows redirects, which is what §11.4 wants:
          // a redirect must not move a pinned, keyId-bound request elsewhere.
        },
        (response) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.byteLength;
            if (deps.maxResponseBytes !== undefined && bytes > deps.maxResponseBytes) {
              const error = new PeerResponseTooLargeError();
              response.destroy(error);
              request.destroy(error);
              reject(error);
              return;
            }
            chunks.push(chunk);
          });
          response.on("error", reject);
          response.on("end", () => {
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(response.headers)) {
              if (Array.isArray(value)) {
                for (const item of value) {
                  responseHeaders.append(name, item);
                }
              } else if (typeof value === "string") {
                responseHeaders.set(name, value);
              }
            }
            const status = response.statusCode ?? 502;
            resolve(new Response(
              status === 204 || status === 304 ? null : Buffer.concat(chunks),
              { status, statusText: response.statusMessage, headers: responseHeaders },
            ));
          });
        },
      );
      let timer = setTimeout(() => request.destroy(new PeerTimeoutError("connect")), connectTimeoutMs);
      request.on("socket", (socket) => {
        const connected = () => {
          clearTimeout(timer);
          timer = setTimeout(() => request.destroy(new PeerTimeoutError("response")), requestResponseTimeoutMs);
        };
        if (!(socket as TLSSocket).encrypted || socket.connecting) socket.once("secureConnect", connected);
        else connected();
      });
      request.once("response", () => clearTimeout(timer));
      request.once("close", () => clearTimeout(timer));
      const signal = init.signal ?? undefined;
      const onAbort = (): void => {
        request.destroy(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
          request.once("close", () => signal.removeEventListener("abort", onAbort));
        }
      }
      request.once("error", (error) => {
        if (signal?.aborted) reject(signal.reason);
        else if (error instanceof PeerTlsPinError || error instanceof PeerTransportError || error instanceof PeerResponseTooLargeError) reject(error);
        else reject(new PeerTlsConnectionError(url.origin, error));
      });
      if (body) {
        request.write(body);
      }
      request.end();
    });
  }

  return {
    async fetch(url, peer, init = {}) {
      const parsed = dialUrl(new URL(url));
      if (parsed.protocol !== "https:") {
        throw new PeerTlsPinError(
          `refusing to use the pinned client for non-https URL ${url}`,
          originOf(parsed),
          peer.spkiFingerprint,
        );
      }
      if (!/^[0-9a-f]{64}$/.test(peer.spkiFingerprint)) {
        throw new PeerTlsPinError(
          `malformed TLS pin for ${url}; expected 64 lowercase hex chars`,
          originOf(parsed),
          peer.spkiFingerprint,
        );
      }
      return RUNTIME_IS_BUN
        ? bunFetch(parsed, peer, init)
        : nodeFetch(parsed, init, { agent: nodePinnedAgent(originOf(parsed), peer) });
    },
    async probeFetch(url, init = {}) {
      const parsed = dialUrl(new URL(url));
      if (parsed.protocol !== "https:") {
        throw new TypeError(`probeFetch is for https URLs only; got ${url}`);
      }
      const { responseTimeoutMs: _requestTimeoutMs, ...restInit } = init;
      const probeInit: RequestInit = { ...restInit, redirect: restInit.redirect ?? "error" };
      if (!RUNTIME_IS_BUN) {
        return nodeFetch(parsed, { ...init, redirect: init.redirect ?? "error" }, { rejectUnauthorized: false });
      }
      try {
        await bunPeerCertificateDer(dialHostname(parsed), defaultPort(parsed), originOf(parsed), undefined, restInit.signal);
      } catch (error) {
        if (restInit.signal?.aborted) throw restInit.signal.reason;
        if (error instanceof PeerTlsPinError || error instanceof PeerTimeoutError) throw error;
        throw new PeerTlsConnectionError(parsed.origin, error);
      }
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(new PeerTimeoutError("response")), effectiveResponseTimeoutMs(init));
      try {
        return await fetch(parsed, {
          ...probeInit,
          signal: AbortSignal.any([timeout.signal, ...(restInit.signal ? [restInit.signal] : [])]),
          tls: { rejectUnauthorized: false, checkServerIdentity: () => undefined, ecdhCurve: meshTlsEcdhCurve() } as BunFetchRequestInit["tls"],
        } satisfies BunFetchRequestInit);
      } catch (error) {
        if (restInit.signal?.aborted) throw restInit.signal.reason;
        if (timeout.signal.aborted) throw timeout.signal.reason;
        throw new PeerTransportError(`node card transport to ${parsed.origin} failed`, { cause: error });
      } finally { clearTimeout(timer); }
    },
    invalidate(origin) {
      let normalized = origin;
      try {
        normalized = originOf(new URL(origin));
      } catch {
        // Keep literal key when caller supplies a non-URL string.
      }
      dropSessions(normalized);
    },
    close() {
      bunSessions.clear();
      for (const entry of nodeAgents.values()) {
        entry.agent.destroy();
      }
      nodeAgents.clear();
    },
  };
}

/** Shared default connector for the mesh peer client. */
export const pinnedHttpsClient: PinnedHttpsClient = createPinnedHttpsClient();
