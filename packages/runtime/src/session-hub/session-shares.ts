import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { lstatSync } from "node:fs";
import type { HubEventInput } from "@openscout/protocol";
import { CLAUDE_TRANSCRIPT_FORMAT, CODEX_TRANSCRIPT_FORMAT } from "../harness-adapter/transcript-descriptors.js";
import type { DiscoveredTranscript } from "../tail/types.js";
import { readBoundedJson } from "./bounded-json.js";
import { sessionHubEventsHttpUrl } from "./config.js";
import { redactHookText, SCOUT_DELIVERY_FOOTER, SCOUT_OPERATOR_FOOTER } from "./hook-normalizer.js";
import { TranscriptTailer, type TranscriptTailOptions } from "./transcript-tailer.js";

type Source = Pick<DiscoveredTranscript, "sessionId" | "source" | "transcriptPath"> &
  Partial<Pick<DiscoveredTranscript, "project" | "cwd">>;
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

// A quoted filename can include spaces. Otherwise stop at the token boundary,
// and don't mistake a relative path, prose slash or URL for a local path.
const root = /(?:file:\/\/|\/(?!\/)|~[\w.-]*\/|[a-z]:[\\/]|\\\\)/.source;
const stop = "\\s\"'`)\\]}>|*”";
const localPath = new RegExp(
  "(?<=(`|\"|'))" + root + "(?:(?!\\1)[^\\r\\n])*(?=\\1)" +
  "|(?<![\\w.\\-/<~])" + root + "[^" + stop + "]*" +
  "|(?:/|\\b[a-z]:\\\\)Users[\\\\/][^" + stop + "]*", "gi");

function sanitize(text: string): string {
  return redactHookText(text)
    .replace(/(?<![\w+.-])[a-z][\w+.-]*:\/\/[^/\s:@]*(?::[^\s@]*)?@/gi, "[redacted]@")
    .replace(/\b(?:sk-|sk_test_|[sr]k_live_|npm_|glpat-|hvs\.|gh[pousr]_|github_pat_|xox[baprs]-|oshub_|osbr_|st1\.|eyJ)[\w.=-]+/gi, "[redacted]")
    .replace(/\bBearer\s+\S+|(?<![\w-])[\w-]{0,48}(?:authorization|secret|password|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*[^\n]+/gi, "[redacted]")
    .replace(localPath, "[path]");
}

const BROKER_DIRECT_DISPATCH_TAIL =
  "Treat this as a direct message to the current session, but return only the broker-visible reply for Scout delivery.";

/** Strip internal Scout broker routing envelopes from user prompts before projecting to shared viewers. */
export function stripScoutBrokerEnvelope(raw: string): string {
  for (const footer of [SCOUT_DELIVERY_FOOTER, SCOUT_OPERATOR_FOOTER]) {
    const match = footer.exec(raw);
    if (match) return raw.slice(0, match.index);
  }
  if (!raw.includes("<!-- SCOUT BROKER REPLY MODE -->") && !raw.includes("<summary>Scout routing context</summary>")) {
    return raw;
  }
  const tailIdx = raw.indexOf(BROKER_DIRECT_DISPATCH_TAIL);
  if (tailIdx >= 0) {
    const after = raw.slice(tailIdx + BROKER_DIRECT_DISPATCH_TAIL.length).trim();
    if (after) return after;
  }
  const cleaned = raw
    .replace(/^\s*(?:\u2316\s*)?.+?\s+(?:->|\u2192)\s+.+?\s+(?:\u00b7|\.)\s+ask:[\w-]+\s*(?:>|\u203a)[^\n]*\n?/iu, "")
    .replace(/^delivery:\s*[^\n]*\n?/im, "")
    .replace(/<!--\s*SCOUT BROKER REPLY MODE\s*-->[\s\S]*?(?=\n\n(?!>|<!--|<details)|$)/gi, "")
    .replace(/<!--\s*SCOUT SESSION SEARCH\s*-->[\s\S]*?(?=\n\n(?!>|<!--|<details)|$)/gi, "")
    .replace(/<!--\s*SCOUT ARTIFACT GUIDANCE\s*-->[\s\S]*?(?=\n\n(?!>|<!--|<details)|$)/gi, "")
    .replace(/<details>\s*<summary>Scout routing context<\/summary>[\s\S]*?<\/details>/gi, "")
    .replace(BROKER_DIRECT_DISPATCH_TAIL, "")
    .trim();
  return cleaned || raw;
}

function safeProvenanceToken(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/\.local$/i, "");
  if (!trimmed || /[\\/\s\p{Cc}]/u.test(trimmed)) return undefined;
  const safe = trimmed.slice(0, maxLen);
  return sanitize(safe) === safe ? safe : undefined;
}

function safeGitBranch(raw: unknown, maxLen = 80): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(trimmed)) return undefined;
  if (trimmed.includes("..") || /^(?:Users|home|var|tmp|etc|opt|usr)\//i.test(trimmed)) return undefined;
  return sanitize(trimmed) === trimmed ? trimmed : undefined;
}

function safeRelativeToolPath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^file:\/\//i, "");
  const parts = normalized.split("/").filter(p => p && p !== "." && p !== "..");
  if (!parts.length) return undefined;
  const basenameOnly = parts.at(-1)!;
  if (!/^[\w.-]{1,80}$/.test(basenameOnly)) return undefined;
  return sanitize(basenameOnly) === basenameOnly ? basenameOnly : undefined;
}

type ShareProvenance = {
  harness?: string;
  gitRepo?: string;
  host?: string;
};

// Keep only opaque IDs and sanitized turn data. The cursor belongs to one
// grant, not one tail read or POST; never inherit a pre-share native ID.
function turnProjector(token: string, baseMeta: ShareProvenance = {}) {
  let turnId: string | undefined;
  let latestModel: string | undefined;
  let latestBranch: string | undefined;
  const metaFields = () => ({
    ...(baseMeta.harness ? { harness: baseMeta.harness } : {}),
    ...(baseMeta.gitRepo ? { gitRepo: baseMeta.gitRepo } : {}),
    ...(baseMeta.host ? { host: baseMeta.host } : {}),
    ...(latestBranch ? { gitBranch: latestBranch } : {}),
    ...(latestModel ? { model: latestModel } : {}),
  });
  return (events: HubEventInput[]) => {
    const projected: HubEventInput[] = [];
    for (const { eventId, kind, at, payload } of events) {
      const branch = safeGitBranch(payload.gitBranch, 80);
      if (branch) latestBranch = branch;
      const model = safeProvenanceToken(payload.model, 80);
      if (model) latestModel = model;

      if (kind === "turn.done") {
        if (turnId) projected.push({ eventId, kind, at, turnId, payload: {} });
        turnId = undefined;
        continue;
      }
      if (kind === "tool.start" && turnId) {
        const toolName = safeProvenanceToken(payload.toolName, 40) ?? "Tool";
        const toolUseId = safeProvenanceToken(payload.toolUseId, 80);
        const filePath = safeRelativeToolPath(payload.filePath) ??
          (Array.isArray(payload.candidatePaths) ? safeRelativeToolPath(payload.candidatePaths[0]) : undefined);
        const command = typeof payload.command === "string" && payload.command.trim()
          ? sanitize(payload.command.replaceAll(token, "[redacted]")).slice(0, 120)
          : undefined;
        projected.push({
          eventId,
          kind,
          at,
          turnId,
          payload: {
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ...(filePath ? { filePath } : {}),
            ...(command ? { command } : {}),
          },
        });
        continue;
      }
      if (kind === "tool.end" && turnId) {
        const toolUseId = safeProvenanceToken(payload.toolUseId, 80);
        projected.push({
          eventId,
          kind,
          at,
          turnId,
          payload: {
            ...(toolUseId ? { toolUseId } : {}),
            ok: payload.ok !== false,
          },
        });
        continue;
      }
      if ((kind !== "turn.user" && kind !== "turn.assistant") || typeof payload.text !== "string") continue;
      if (kind === "turn.user") turnId = randomUUID();
      const rawText = kind === "turn.user" ? stripScoutBrokerEnvelope(payload.text) : payload.text;
      const text = sanitize(rawText.replaceAll(token, "[redacted]"));
      projected.push({ eventId, kind, at, turnId, payload: { text, ...metaFields() } });
    }
    return projected;
  };
}

class ShareFailure extends Error {}

/** Process-local grants only. No host registration, spool, reconnect or replay. */
export class SessionShares {
  private readonly active = new Map<string, Active>();
  private readonly stopped = new Map<string, string>();
  private closed = false;

  constructor(
    private readonly transcripts: () => readonly Source[],
    private readonly send: typeof fetch = fetch,
    private readonly pollMs = 500,
  ) {}

  status(sessionId: unknown) {
    const key = id(sessionId);
    const current = this.active.get(key);
    if (current) return { ...current.share, active: true, confirmed: current.confirmed };
    const stoppedReason = this.stopped.get(key);
    return { sessionId, active: false, ...(stoppedReason ? { stoppedReason } : {}) };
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
    const repoCandidate = source.project?.trim() || (source.cwd ? basename(source.cwd) : undefined);
    const provenance: ShareProvenance = {
      harness: safeProvenanceToken(source.source, 32),
      gitRepo: safeProvenanceToken(repoCandidate, 80),
      host: safeProvenanceToken(hostname(), 40),
    };
    const current: Active = {
      share: { sessionId, spaceId, computeSource, includeEarlier },
      controller: new AbortController(), lease, confirmed: false,
    };
    this.stopped.delete(sessionId);
    this.active.set(sessionId, current);
    this.publish(current, source.transcriptPath, options, url, token, provenance);
    return this.status(sessionId);
  }

  stop(sessionId: unknown) {
    const current = this.active.get(id(sessionId));
    if (current) this.finish(current, "operator");
    return this.status(sessionId);
  }

  private finish(current: Active, reason: string) {
    const { sessionId } = current.share;
    this.active.delete(sessionId);
    this.stopped.set(sessionId, reason);
    if (this.stopped.size > 256) this.stopped.delete(this.stopped.keys().next().value!);
    clearTimeout(current.timer);
    current.controller.abort();
  }

  close() {
    this.closed = true;
    for (const current of this.active.values()) this.finish(current, "shutdown");
  }

  private async post(current: Active, url: string, token: string, events: HubEventInput[]) {
    const { signal } = current.controller;
    // Retry the identical bytes once, including the event and turn IDs.
    const body = JSON.stringify({ ...current.share, events });
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      try {
        const response = await this.send(url, {
          method: "POST", redirect: "error",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body, signal: deadline,
        });
        if (response.status === 429 || response.status === 503) {
          await response.body?.cancel();
          throw new ShareFailure("unavailable");
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new ShareFailure("rejected");
        }
        return await readBoundedJson(response, 32 * 1024, deadline) as Record<string, unknown>;
      } catch (error) {
        signal.throwIfAborted();
        const timeout = deadline.aborted || (error instanceof Error && error.name === "TimeoutError");
        if (!timeout && !(error instanceof ShareFailure && error.message === "unavailable")) {
          throw error instanceof ShareFailure ? error : new ShareFailure("transport_error");
        }
        if (attempt) throw new ShareFailure(timeout ? "timeout" : "unavailable");
        await delay(250, undefined, { signal });
      }
    }
  }

  private publish(current: Active, path: string, options: TranscriptTailOptions, url: string, token: string, provenance: ShareProvenance = {}) {
    const { signal } = current.controller;
    const tailer = new TranscriptTailer();
    const turns = turnProjector(token, provenance);
    let lastSent = 0;
    const tick = async () => {
      if (signal.aborted) return;
      try {
        // Confirm the space grant before sending content; renew while idle.
        const events = current.confirmed ? turns((await tailer.tail(path, options)).events) : [];
        if (signal.aborted) return;
        // An empty opening/heartbeat batch still requires a scoped ACK.
        const heartbeat = !current.confirmed || Date.now() - lastSent >= 15_000;
        const end = Math.max(events.length, heartbeat ? 1 : 0);
        for (let offset = 0; offset < end; offset += 250) {
          const ack = await this.post(current, url, token, events.slice(offset, offset + 250));
          if (signal.aborted) return;
          // A legacy host-wide endpoint returning only lastSeq is NOT proof
          // that the session is bound to the requested space.
          if (ack?.revoked) throw new ShareFailure("revoked");
          if (ack?.spaceId !== current.share.spaceId || ack.sessionId !== current.share.sessionId) {
            throw new ShareFailure("scope_mismatch");
          }
          if (ack.prompt !== undefined) {
            const lease = current.lease;
            if (!lease?.token || lease.token !== ack.leaseToken || !(lease.expiresAt > Date.now()) ||
                typeof ack.prompt !== "string") throw new ShareFailure("read_only");
            lease.prompt(ack.prompt, signal);
          }
          current.confirmed = true;
          lastSent = Date.now();
        }
        if (!signal.aborted) current.timer = setTimeout(tick, events.length ? 0 : this.pollMs);
      } catch (error) {
        if (!signal.aborted) this.finish(current, error instanceof ShareFailure ? error.message : "publisher_error");
      }
    };
    void tick();
  }
}
