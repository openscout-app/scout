/**
 * Reads another machine's refusal and says what it means here.
 *
 * The answer is written by the peer, or by a proxy in front of it. Only a short,
 * redacted, one-line reason leaves this module. An HTML page or other text that
 * is not a Scout error is named, never quoted.
 */
import {
  compareScoutBuilds,
  formatScoutNodeBuild,
  isScoutBuildMismatch,
  type PeerRejectionOrigin,
  type PeerRejectionRecord,
  type ScoutBuildDrift,
  type ScoutNodeBuild,
} from "@openscout/protocol";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";

import { redactDiagnosticText } from "./diagnostic-report.js";
import type { PeerRejectedError } from "./peer-rejected-error.js";

/** A Scout error body is well below this. The rest of a larger answer is not read. */
export const PEER_ERROR_BODY_MAX_BYTES = 64 * 1024;
export const PEER_ERROR_DETAIL_MAX = 240;
const PEER_ERROR_CODE_MAX = 64;
const PEER_LABEL_MAX = 60;

export type PeerErrorBody = {
  kind: "json" | "html" | "text" | "empty";
  code?: string;
  detail?: string;
};

const HTML_PATTERN = /<\s*(?:!doctype|\/?(?:html|head|body|title|script|style|center|div|span|table|pre|h[1-6]|p|a|img|iframe|svg)\b)/i;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g;
/** Signed Scout turn credentials and JWTs. */
const SIGNED_TOKEN_PATTERN = /\b(?:st1\.|eyJ)[A-Za-z0-9._~+/=-]{8,}/g;
const CODE_PATTERN = /^[a-z][a-z0-9_.-]*$/i;

/** One bounded, redacted line of peer text, or undefined when nothing is fit to show. */
export function cleanPeerText(value: unknown, max = PEER_ERROR_DETAIL_MAX): string | undefined {
  if (typeof value !== "string" || HTML_PATTERN.test(value)) return undefined;
  const line = value.replace(CONTROL_PATTERN, " ");
  // Redacted before it is cut, so no part of a token survives the cut.
  const clean = redactDiagnosticText(redactSecrets(line).replace(SIGNED_TOKEN_PATTERN, "[REDACTED TOKEN]"))
    // Origin tags are Scout's own verdict on this machine; a peer cannot supply one.
    .replace(/\[origin=[^\]]*\]?/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return undefined;
  const characters = Array.from(clean);
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : clean;
}

function cleanPeerCode(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > PEER_ERROR_CODE_MAX || !CODE_PATTERN.test(value.trim())) return undefined;
  const clean = cleanPeerText(value, PEER_ERROR_CODE_MAX);
  return clean && CODE_PATTERN.test(clean) ? clean : undefined;
}

function firstClean(values: unknown[]): string | undefined {
  for (const value of values) {
    const clean = cleanPeerText(value);
    if (clean) return clean;
  }
  return undefined;
}

/** The code and message in a peer's error answer, safe to store and show. */
export function readPeerErrorBody(body: string | undefined): PeerErrorBody {
  const text = body?.trim();
  if (!text) return { kind: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: HTML_PATTERN.test(text) ? "html" : "text" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "json" };
  const input = parsed as Record<string, unknown>;
  const nested = input.error && typeof input.error === "object" && !Array.isArray(input.error)
    ? input.error as Record<string, unknown>
    : {};
  const code = cleanPeerCode(input.error) ?? cleanPeerCode(input.code) ?? cleanPeerCode(nested.code);
  const detail = firstClean([input.detail, input.message, nested.detail, nested.message, code ? undefined : input.error]);
  return { kind: "json", ...(code ? { code } : {}), ...(detail && detail !== code ? { detail } : {}) };
}

/** One phrase for the answer: its code and message, or what came instead of them. */
export function describePeerErrorBody(body: string | undefined): string | undefined {
  const read = readPeerErrorBody(body);
  if (read.kind === "html") return "the answer was an HTML page, not a Scout error";
  if (read.kind === "text") return "the answer was not a Scout error";
  return [read.code, read.detail].filter(Boolean).join(": ") || undefined;
}

/** `400 Bad Request`. The reason phrase is peer text too. */
export function describePeerStatus(status: number, statusText: string): string {
  return [String(status), cleanPeerText(statusText, PEER_LABEL_MAX)].filter(Boolean).join(" ");
}

/** Read at most `PEER_ERROR_BODY_MAX_BYTES` of a refusal, then drop the rest. */
export async function readPeerErrorText(response: Response): Promise<string | undefined> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let remaining = PEER_ERROR_BODY_MAX_BYTES;
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.byteLength;
    }
    await reader.cancel().catch(() => undefined);
    return text;
  } catch {
    return undefined;
  }
}

/** Statuses that say the request itself did not fit what the peer accepts. */
const SHAPE_STATUSES = new Set([400, 415, 422]);
/** Statuses that say the peer has no such route or protocol. */
const MISSING_ROUTE_STATUSES = new Set([405, 426]);
const TRANSIENT_STATUSES = new Set([408, 425, 429]);

function rejectionOrigin(
  status: number,
  read: PeerErrorBody,
  mismatch: boolean,
): { errorOrigin: PeerRejectionOrigin; retryable: boolean; missingRoute?: true } {
  const said = `${read.code ?? ""} ${read.detail ?? ""}`;
  if (/\bpeer_not_post_quantum\b/.test(said)) return { errorOrigin: "scout_version", retryable: false };
  // A 404 that names a record is about the request. A bare one is about the route.
  const bareNotFound = status === 404 && !read.detail && (!read.code || read.code === "not_found");
  // An older gate denies a route name it does not know as local-only.
  if (bareNotFound || MISSING_ROUTE_STATUSES.has(status) || (status === 403 && /\broute is local-only\b/.test(said))) {
    return { errorOrigin: "scout_version", retryable: false, missingRoute: true };
  }
  if (status === 401 || status === 403) return { errorOrigin: "scout_transport", retryable: false };
  if (status >= 500 || TRANSIENT_STATUSES.has(status)) return { errorOrigin: "scout_transport", retryable: true };
  // The peer read the request well enough to look for its target.
  const namesTarget = /\bunknown target agent\b/.test(said);
  if (SHAPE_STATUSES.has(status) && mismatch && !namesTarget) return { errorOrigin: "scout_version", retryable: false };
  return { errorOrigin: "caller_input", retryable: false };
}

function driftAdvice(
  drift: ScoutBuildDrift,
  peer: string,
  localBuild: ScoutNodeBuild,
  peerBuild: ScoutNodeBuild,
): { fact: string; fix: string } | null {
  if (!isScoutBuildMismatch(drift)) return null;
  const commit = drift === "different";
  const here = formatScoutNodeBuild(localBuild, { commit });
  const there = formatScoutNodeBuild(peerBuild, { commit });
  if (drift === "behind") return { fact: `${peer} runs Scout ${there}, behind ${here} on this machine.`, fix: `Run \`scout update\` on ${peer}` };
  if (drift === "ahead") return { fact: `This machine runs Scout ${here}, behind ${there} on ${peer}.`, fix: "Run `scout update` on this machine" };
  return { fact: `${peer} runs Scout ${there} and this machine runs ${here}.`, fix: "Update both machines to the same build" };
}

/** Compare a refusal with both builds, and name who can act on it. */
export function diagnosePeerRejection(
  error: Pick<PeerRejectedError, "status" | "body">,
  context: { localBuild: ScoutNodeBuild; peerBuild: ScoutNodeBuild; peerName?: string },
): PeerRejectionRecord {
  const read = readPeerErrorBody(error.body);
  const { localBuild, peerBuild } = context;
  const drift = compareScoutBuilds(localBuild, peerBuild);
  const versionMismatch = isScoutBuildMismatch(drift);
  const { missingRoute, ...origin } = rejectionOrigin(error.status, read, versionMismatch);
  const peer = cleanPeerText(context.peerName, PEER_LABEL_MAX)?.replaceAll("`", "") || "the other machine";
  const advice = driftAdvice(drift, peer, localBuild, peerBuild);

  let next: string | undefined;
  if (origin.errorOrigin === "scout_version") {
    next = advice
      ? `${advice.fact} ${advice.fix}, then send again. A plain retry will be refused again.`
      : missingRoute
        ? `${peer} does not offer this route, so it probably runs an older Scout. Run \`scout update\` on ${peer}, then send again.`
        : `Run \`scout update\` on ${peer} and on this machine, then send again.`;
  } else if (origin.errorOrigin === "caller_input") {
    next = `Change the request before you send it again.${advice ? ` ${advice.fact} ${advice.fix} if the request looks correct.` : ""}`;
  } else if (!origin.retryable) {
    next = `Run \`scout mesh doctor\` to check the trust between this machine and ${peer}.${advice ? ` ${advice.fact}` : ""}`;
  }
  return {
    status: error.status,
    ...(read.code ? { code: read.code } : {}),
    ...(read.detail ? { detail: read.detail } : {}),
    ...origin,
    localBuild,
    peerBuild,
    drift,
    versionMismatch,
    ...(next ? { next: next.replace(/(^|\. )the other machine/g, "$1The other machine") } : {}),
  };
}
