/**
 * Bounded plain-text extraction, allowlist matching, and immutable provenance
 * construction for inbound Gmail and Google Chat messages.
 *
 * v0.1 deliberately refuses HTML, attachments, PDFs, nested RFC-822 payloads,
 * and external resources so hostile rich formats never execute local parsers.
 */

import {
  WORKSPACE_SUGGESTION_LIMITS,
  type ImmutableSourceProvenance,
  type SanitizedInboundItem,
  type WorkspaceAllowRule,
} from "@openscout/protocol";

/** Bidi overrides, isolates, direction marks, and invisible zero-width controls. */
const BIDI_AND_INVISIBLE_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function escapeBidiAndInvisibleControls(input: string): string {
  return input
    .replace(BIDI_AND_INVISIBLE_RE, (ch) => `[U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`)
    .replace(CONTROL_CHARS_RE, "");
}

function normalizePlainText(input: string, maxChars: number): string {
  const cleaned = escapeBidiAndInvisibleControls(input.replace(/\r\n?/g, "\n")).trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Extract the bare email address from a header like `"Alice" <alice@example.com>`. */
export function extractEmailAddress(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const cleaned = escapeBidiAndInvisibleControls(headerValue).trim();
  const angleMatch = cleaned.match(/<([^<>\s]+@[^<>\s]+)>/);
  const candidate = (angleMatch ? angleMatch[1]! : cleaned).trim().toLowerCase();
  const at = candidate.indexOf("@");
  if (at <= 0 || at !== candidate.lastIndexOf("@") || at === candidate.length - 1 || /\s/.test(candidate)) {
    return null;
  }
  return candidate;
}

export interface RawGmailHeader {
  name: string;
  value: string;
}

export interface RawGmailMessagePart {
  mimeType?: string;
  filename?: string;
  headers?: RawGmailHeader[];
  body?: {
    attachmentId?: string;
    size?: number;
    data?: string;
  };
  parts?: RawGmailMessagePart[];
}

export interface RawGmailMessageInput {
  source: "gmail";
  accountId: string;
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate?: string | number;
  snippet?: string;
  payload?: RawGmailMessagePart;
  /** Optional raw plain text when a connector already decoded inline text/plain. */
  plainText?: string;
}

export interface RawGoogleChatMessageInput {
  source: "google-chat";
  accountId: string;
  /** Message resource name or unique ID. */
  name: string;
  spaceId: string;
  threadId?: string;
  senderName?: string;
  senderType?: "HUMAN" | "BOT" | string;
  mentionedOperator?: boolean;
  createTime?: string | number;
  text?: string;
}

export type RawWorkspaceInboundInput = RawGmailMessageInput | RawGoogleChatMessageInput;

export type WorkspaceExtractionResult =
  | { ok: true; item: SanitizedInboundItem; rule: WorkspaceAllowRule }
  | { ok: false; reason: string; ruleId?: string };

function headerMap(headers: readonly RawGmailHeader[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const h of headers ?? []) {
    if (!h || typeof h.name !== "string" || typeof h.value !== "string") continue;
    const key = h.name.trim().toLowerCase();
    if (!map.has(key)) map.set(key, h.value.trim());
  }
  return map;
}

function isBulkMail(headers: Map<string, string>): boolean {
  if (headers.has("list-unsubscribe") || headers.has("list-id")) return true;
  const precedence = (headers.get("precedence") ?? "").toLowerCase();
  if (/^(?:bulk|list|junk|auto_reply)$/.test(precedence)) return true;
  const autoSubmitted = (headers.get("auto-submitted") ?? "").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") return true;
  return false;
}

function decodeBase64UrlBounded(data: string, maxBytes: number): { ok: true; text: string } | { ok: false; reason: string } {
  const compact = data.replace(/\s+/g, "");
  // 4 base64 chars decode to at most 3 bytes; reject oversized payloads before allocating full buffer.
  const estimatedBytes = Math.ceil((compact.length * 3) / 4);
  if (estimatedBytes > maxBytes + 64) {
    return { ok: false, reason: "plain_text_exceeds_limit" };
  }
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const buf = Buffer.from(normalized + pad, "base64");
  if (buf.byteLength > maxBytes) {
    return { ok: false, reason: "plain_text_exceeds_limit" };
  }
  return { ok: true, text: buf.toString("utf8") };
}

function findInlinePlainTextPart(
  root: RawGmailMessagePart | undefined,
  maxDepth: number,
  maxParts: number,
): { ok: true; data: string } | { ok: false; reason: string } {
  if (!root) return { ok: false, reason: "missing_payload" };
  let visited = 0;
  const queue: Array<{ part: RawGmailMessagePart; depth: number }> = [{ part: root, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    visited += 1;
    if (visited > maxParts) return { ok: false, reason: "mime_parts_exceeded" };
    if (current.depth > maxDepth) return { ok: false, reason: "mime_depth_exceeded" };

    const mime = (current.part.mimeType ?? "").trim().toLowerCase();
    // Never descend into attached/nested forwarded messages.
    if (mime === "message/rfc822" || mime === "message/global") continue;

    const hasFilename = Boolean(current.part.filename && current.part.filename.trim().length > 0);
    const hasAttachmentId = Boolean(current.part.body?.attachmentId);

    if (mime === "text/plain" && !hasFilename && !hasAttachmentId && typeof current.part.body?.data === "string" && current.part.body.data.trim().length > 0) {
      return { ok: true, data: current.part.body.data };
    }

    if (Array.isArray(current.part.parts)) {
      for (const child of current.part.parts) {
        if (child && typeof child === "object") {
          queue.push({ part: child, depth: current.depth + 1 });
        }
      }
    }
  }

  return { ok: false, reason: "unsupported_format_no_inline_plain_text" };
}

function parseTimestampMs(raw: string | number | undefined, fallbackNow: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackNow;
}

function sanitizeUrlIdSegment(value: string): string {
  return encodeURIComponent(value.trim());
}

export function buildGmailOriginalUrl(threadId: string): string {
  return `https://mail.google.com/mail/u/0/#all/${sanitizeUrlIdSegment(threadId)}`;
}

export function buildGoogleChatOriginalUrl(spaceId: string, threadId?: string): string {
  const bareSpace = spaceId.replace(/^spaces\//, "");
  const base = `https://chat.google.com/room/${sanitizeUrlIdSegment(bareSpace)}`;
  if (!threadId) return base;
  const bareThread = threadId.split("/").pop() ?? threadId;
  return `${base}/${sanitizeUrlIdSegment(bareThread)}`;
}

export function matchGmailAllowRule(
  input: RawGmailMessageInput,
  fromAddress: string | null,
  rules: readonly WorkspaceAllowRule[],
): WorkspaceAllowRule | null {
  const labels = new Set((input.labelIds ?? []).map((l) => l.trim()).filter(Boolean));
  for (const rule of rules) {
    if (!rule.enabled || rule.source !== "gmail") continue;
    if (rule.accountId !== input.accountId) continue;
    const labelOk = !rule.labelIds || rule.labelIds.length === 0 || rule.labelIds.some((l) => labels.has(l));
    const fromOk = !rule.fromAddresses || rule.fromAddresses.length === 0
      || (fromAddress !== null && rule.fromAddresses.includes(fromAddress));
    if (labelOk && fromOk) return rule;
  }
  return null;
}

export function matchGoogleChatAllowRule(
  input: RawGoogleChatMessageInput,
  rules: readonly WorkspaceAllowRule[],
): WorkspaceAllowRule | null {
  for (const rule of rules) {
    if (!rule.enabled || rule.source !== "google-chat") continue;
    if (rule.accountId !== input.accountId) continue;
    if (!rule.spaceIds.includes(input.spaceId)) continue;
    if (rule.requireMention && input.mentionedOperator !== true) continue;
    return rule;
  }
  return null;
}

export function extractAndAdmitWorkspaceItem(
  input: RawWorkspaceInboundInput,
  rules: readonly WorkspaceAllowRule[],
  now = Date.now(),
): WorkspaceExtractionResult {
  if (input.source === "gmail") {
    const serializedSize = Buffer.byteLength(JSON.stringify(input), "utf8");
    if (serializedSize > WORKSPACE_SUGGESTION_LIMITS.maxMimeResponseBytes) {
      return { ok: false, reason: "payload_too_large" };
    }

    const headers = headerMap(input.payload?.headers);
    const fromHeader = headers.get("from") ?? "";
    const replyToHeader = headers.get("reply-to");
    const fromAddr = extractEmailAddress(fromHeader);
    const replyToAddr = extractEmailAddress(replyToHeader);

    const rule = matchGmailAllowRule(input, fromAddr, rules);
    if (!rule) return { ok: false, reason: "not_allowlisted" };

    if (rule.source === "gmail" && rule.ignoreBulkHeaders && isBulkMail(headers)) {
      return { ok: false, reason: "bulk_header_suppressed", ruleId: rule.id };
    }

    let plainText: string;
    if (typeof input.plainText === "string" && input.plainText.trim().length > 0) {
      if (Buffer.byteLength(input.plainText, "utf8") > WORKSPACE_SUGGESTION_LIMITS.maxPlainTextBytes) {
        return { ok: false, reason: "plain_text_exceeds_limit", ruleId: rule.id };
      }
      plainText = normalizePlainText(input.plainText, WORKSPACE_SUGGESTION_LIMITS.maxPlainTextBytes);
    } else {
      const part = findInlinePlainTextPart(
        input.payload,
        WORKSPACE_SUGGESTION_LIMITS.maxMimeDepth,
        WORKSPACE_SUGGESTION_LIMITS.maxMimeParts,
      );
      if (!part.ok) return { ok: false, reason: part.reason, ruleId: rule.id };
      const decoded = decodeBase64UrlBounded(part.data, WORKSPACE_SUGGESTION_LIMITS.maxPlainTextBytes);
      if (!decoded.ok) return { ok: false, reason: decoded.reason, ruleId: rule.id };
      plainText = normalizePlainText(decoded.text, WORKSPACE_SUGGESTION_LIMITS.maxPlainTextBytes);
    }

    if (!plainText) {
      return { ok: false, reason: "empty_plain_text", ruleId: rule.id };
    }

    const subject = normalizePlainText(
      headers.get("subject") ?? input.snippet ?? "(no subject)",
      WORKSPACE_SUGGESTION_LIMITS.maxSubjectChars,
    );
    const fromDisplay = escapeBidiAndInvisibleControls(fromAddr ?? (fromHeader || "unknown"));
    const replyToDisplay = replyToAddr ? escapeBidiAndInvisibleControls(replyToAddr) : undefined;
    const replyToMismatch = Boolean(replyToAddr && fromAddr && replyToAddr !== fromAddr);

    const provenance: ImmutableSourceProvenance = Object.freeze({
      source: "gmail",
      accountId: input.accountId,
      externalId: input.id,
      threadId: input.threadId || input.id,
      fromDisplay,
      ...(replyToDisplay ? { replyToDisplay } : {}),
      replyToMismatch,
      subjectOrSnippet: subject,
      receivedAt: parseTimestampMs(input.internalDate, now),
      openOriginalUrl: buildGmailOriginalUrl(input.threadId || input.id),
    });

    return { ok: true, item: { provenance, plainText }, rule };
  }

  // Google Chat
  const rule = matchGoogleChatAllowRule(input, rules);
  if (!rule) return { ok: false, reason: "not_allowlisted" };
  if (rule.source === "google-chat" && rule.ignoreBots && (input.senderType ?? "").toUpperCase() === "BOT") {
    return { ok: false, reason: "bot_suppressed", ruleId: rule.id };
  }

  const rawText = typeof input.text === "string" ? input.text : "";
  if (Buffer.byteLength(rawText, "utf8") > WORKSPACE_SUGGESTION_LIMITS.maxPlainTextBytes) {
    return { ok: false, reason: "plain_text_exceeds_limit", ruleId: rule.id };
  }
  const plainText = normalizePlainText(rawText, WORKSPACE_SUGGESTION_LIMITS.maxPlainTextBytes);
  if (!plainText) {
    return { ok: false, reason: "empty_plain_text", ruleId: rule.id };
  }

  const fromDisplay = escapeBidiAndInvisibleControls((input.senderName ?? "unknown").trim() || "unknown");
  const subjectOrSnippet = normalizePlainText(plainText.split("\n")[0] ?? plainText, WORKSPACE_SUGGESTION_LIMITS.maxSubjectChars);

  const provenance: ImmutableSourceProvenance = Object.freeze({
    source: "google-chat",
    accountId: input.accountId,
    externalId: input.name,
    threadId: input.threadId ?? input.name,
    spaceId: input.spaceId,
    fromDisplay,
    replyToMismatch: false,
    subjectOrSnippet,
    receivedAt: parseTimestampMs(input.createTime, now),
    openOriginalUrl: buildGoogleChatOriginalUrl(input.spaceId, input.threadId),
  });

  return { ok: true, item: { provenance, plainText }, rule };
}
