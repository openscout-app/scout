import { lstatSync } from "node:fs";
import type { HubEventInput } from "@openscout/protocol";
import { CLAUDE_TRANSCRIPT_FORMAT, CODEX_TRANSCRIPT_FORMAT } from "../harness-adapter/transcript-descriptors.js";
import type { DiscoveredTranscript } from "../tail/types.js";
import { readBoundedJson } from "./bounded-json.js";
import { sessionHubEventsHttpUrl } from "./config.js";
import { redactHookText } from "./hook-normalizer.js";
import { TranscriptTailer, type TranscriptTailOptions } from "./transcript-tailer.js";

type Source = Pick<DiscoveredTranscript, "sessionId" | "source" | "transcriptPath">;
type Share = {
  sessionId: string;
  spaceId: string;
  computeSource: "host" | "peer" | "cloud";
  includeEarlier: boolean;
};
// Only trusted in-process code can attach a lease; never deserialize one
// from start options or accept a remote "approved" bit.
type HostLease = {
  token: string;
  expiresAt: number;
  prompt: (text: string, signal: AbortSignal) => void;
};
type Active = {
  share: Share;
  controller: AbortController;
  lease?: HostLease;
  timer?: ReturnType<typeof setTimeout>;
  confirmed: boolean;
};

function id(value: unknown): string {
  if (typeof value !== "string" || !/^[\w-][\w.:-]{0,199}$/.test(value) || sanitize(value) !== value) {
    throw new Error("Expected a session or space identifier");
  }
  return value;
}

function sanitize(text: string): string {
  return redactHookText(text)
    .replace(/(?:\/(?:Users|home|root)\/|[a-z]:\\Users\\|~\/)[^\n]*/gi, "[home]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|oshub_|osbr_|st1\.|eyJ)[\w.=-]+/gi, "[redacted]")
    .replace(/\bBearer\s+\S+|[\w-]*(?:secret|password|token|api[_-]?key)["']?\s*[:=]\s*[^\n]+/gi, "[redacted]");
}

// Whitelist fields, not just kinds: native turn IDs, tool data and candidate
// paths never cross this boundary, even if the hub event schema grows.
function turns(events: HubEventInput[], token: string): HubEventInput[] {
  return events.flatMap(({ eventId, kind, at, payload }) => {
    if ((kind !== "turn.user" && kind !== "turn.assistant") || typeof payload.text !== "string") return [];
    return [{ eventId, kind, at, payload: { text: sanitize(payload.text.replaceAll(token, "[redacted]")) } }];
  });
}

/** Process-local grants only. No host registration, spool, reconnect or replay. */
export class SessionShares {
  private readonly active = new Map<string, Active>();
  private closed = false;

  constructor(
    private readonly transcripts: () => readonly Source[],
    private readonly send: typeof fetch = fetch,
    private readonly pollMs = 500,
  ) {}

  status(sessionId: unknown) {
    const current = this.active.get(id(sessionId));
    return current ? { ...current.share, active: true, confirmed: current.confirmed } : { sessionId, active: false };
  }

  start(input: Record<string, unknown>, lease?: HostLease) {
    const sessionId = id(input.sessionId);
    const spaceId = id(input.spaceId);
    const { computeSource = "host", includeEarlier = false, hubUrl, token } = input;
    if (this.closed || this.active.has(sessionId)) throw new Error("Broker closing or session already shared");
    if (computeSource !== "host" && computeSource !== "peer" && computeSource !== "cloud") throw new Error("Invalid computeSource");
    if (typeof includeEarlier !== "boolean" || typeof hubUrl !== "string" ||
        typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) throw new Error("Invalid share options");
    let url: string;
    try { url = sessionHubEventsHttpUrl(hubUrl, sessionId); }
    catch { throw new Error("Expected HTTPS hubUrl without credentials, query or fragment"); }

    const matches = this.transcripts().filter(entry => entry.sessionId === sessionId);
    const source = matches[0];
    if (!source || matches.length !== 1 || (source.source !== CLAUDE_TRANSCRIPT_FORMAT.eventSource && source.source !== CODEX_TRANSCRIPT_FORMAT.eventSource)) {
      throw new Error("Expected one discovered Claude or Codex session with this native sessionId");
    }
    let file;
    try { file = lstatSync(source.transcriptPath); }
    catch { throw new Error("Session transcript unavailable"); }
    if (!file.isFile()) throw new Error("Expected a regular transcript");
    const options: TranscriptTailOptions = {
      sessionId, harness: source.source, maxReadBytes: 256 * 1024,
      pinned: { dev: file.dev, ino: file.ino, startOffset: includeEarlier ? 0 : file.size },
    };
    const current: Active = {
      share: { sessionId, spaceId, computeSource, includeEarlier },
      controller: new AbortController(), lease, confirmed: false,
    };
    this.active.set(sessionId, current);
    this.publish(current, source.transcriptPath, options, url, token);
    return this.status(sessionId);
  }

  stop(sessionId: unknown) {
    const current = this.active.get(id(sessionId));
    if (current) {
      this.active.delete(current.share.sessionId);
      clearTimeout(current.timer);
      current.controller.abort();
    }
    return this.status(sessionId);
  }

  close() {
    this.closed = true;
    for (const key of this.active.keys()) this.stop(key);
  }

  private publish(current: Active, path: string, options: TranscriptTailOptions, url: string, token: string) {
    const { signal } = current.controller;
    const tailer = new TranscriptTailer();
    let lastSent = 0;
    const tick = async () => {
      if (signal.aborted) return;
      try {
        // Confirm the space grant before sending content; renew while idle.
        const events = current.confirmed ? turns((await tailer.tail(path, options)).events, token) : [];
        if (signal.aborted) return;
        if (!current.confirmed || events.length || Date.now() - lastSent >= 15_000) {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
          const response = await this.send(url, {
            method: "POST", redirect: "error",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ ...current.share, events }),
            signal: deadline,
          });
          const ack = await readBoundedJson(response, 32 * 1024, deadline) as Record<string, unknown>;
          if (signal.aborted) return;
          // A legacy host-wide endpoint returning only lastSeq is NOT proof
          // that the session is bound to the requested space.
          if (ack.revoked || ack.spaceId !== current.share.spaceId || ack.sessionId !== current.share.sessionId) {
            throw new Error("Share revoked or not scoped");
          }
          if (ack.prompt !== undefined) {
            const lease = current.lease;
            if (!lease?.token || lease.token !== ack.leaseToken || !(lease.expiresAt > Date.now()) ||
                typeof ack.prompt !== "string") throw new Error("Read-only share");
            lease.prompt(ack.prompt, signal);
          }
          current.confirmed = true;
          lastSent = Date.now();
        }
        if (!signal.aborted) current.timer = setTimeout(tick, events.length ? 0 : this.pollMs);
      } catch {
        if (!signal.aborted) this.stop(current.share.sessionId);
      }
    };
    void tick();
  }
}
