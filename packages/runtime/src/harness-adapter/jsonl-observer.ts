import { open, readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { clampSummaryBytes, DriftMeter, sha256Hex } from "./drift-meter.js";
import {
  MAX_OBSERVED_SUMMARY_BYTES,
  type AdapterRawRef,
  type HarnessObservePort,
  type ObservedEventKind,
  type ObservedHarnessEvent,
  type ObservedUsage,
  type ObserveParseError,
  type ObserveResult,
  type ObserveTarget,
  type RawRefResolution,
} from "./types.js";

export interface JsonlObserverSpec {
  readonly adapterId: string;
  /** File extensions matched during directory sweeps (defaults to [".jsonl", ".ndjson"]). */
  readonly extensions?: readonly string[];
  /** Dotted field paths searched in order to extract the native record type. */
  readonly typeFields?: readonly string[];
  /** Dotted field paths searched in order to extract an event timestamp. */
  readonly timestampFields?: readonly string[];
  /** Dotted field paths searched in order to build a short human-readable summary. */
  readonly summaryFields?: readonly string[];
  /** Dotted field paths searched in order to extract a model identifier. */
  readonly modelFields?: readonly string[];
  /** Dotted field paths searched in order to locate a usage object. */
  readonly usageFields?: readonly string[];
  /** Declarative mapping from native record type string -> canonical ObservedEventKind. */
  readonly kindMap?: Readonly<Record<string, ObservedEventKind>>;
}

const DEFAULT_EXTENSIONS = [".jsonl", ".ndjson"] as const;
const DEFAULT_TYPE_FIELDS = ["type", "event", "kind", "payload.type", "message.role", "role"] as const;
const DEFAULT_TIMESTAMP_FIELDS = ["timestamp", "ts", "created_at", "createdAt", "time", "payload.timestamp"] as const;
const DEFAULT_SUMMARY_FIELDS = [
  "summary",
  "text",
  "content",
  "message.content",
  "payload.text",
  "payload.content",
  "payload.message",
  "payload.name",
  "tool_name",
  "name",
] as const;
const DEFAULT_MODEL_FIELDS = [
  "model",
  "message.model",
  "payload.model",
  "payload.info.model",
  "metadata.model",
] as const;
const DEFAULT_USAGE_FIELDS = [
  "usage",
  "message.usage",
  "payload.usage",
  "payload.info.last_token_usage",
  "payload.info.total_token_usage",
] as const;

const DEFAULT_KIND_MAP: Readonly<Record<string, ObservedEventKind>> = {
  user: "user",
  user_message: "user",
  human: "user",
  assistant: "assistant",
  agent_message: "assistant",
  tool: "tool",
  tool_use: "tool",
  tool_call: "tool",
  function_call: "tool",
  tool_result: "tool-result",
  "tool-result": "tool-result",
  function_call_output: "tool-result",
  system: "system",
  session_meta: "system",
  turn_context: "system",
  summary: "system",
  progress: "system",
  permission: "decision",
  approval: "decision",
  decision: "decision",
};

function getByPath(obj: unknown, dottedPath: string): unknown {
  let current: unknown = obj;
  for (const segment of dottedPath.split(".")) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function firstString(obj: unknown, paths: readonly string[]): string | undefined {
  for (const path of paths) {
    const value = getByPath(obj, path);
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function extractTextFromValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.trim()) {
        parts.push(item.trim());
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        if (typeof record.text === "string" && record.text.trim()) {
          parts.push(record.text.trim());
        } else if (typeof record.thinking === "string" && record.thinking.trim()) {
          parts.push(record.thinking.trim());
        } else if (typeof record.name === "string" && record.name.trim()) {
          parts.push(`[${record.name.trim()}]`);
        } else if (typeof record.content === "string" && record.content.trim()) {
          parts.push(record.content.trim());
        }
      }
      if (parts.join(" ").length >= MAX_OBSERVED_SUMMARY_BYTES) break;
    }
    const joined = parts.join(" ").trim();
    return joined.length > 0 ? joined : undefined;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string" && record.text.trim()) return record.text.trim();
    if (typeof record.summary === "string" && record.summary.trim()) return record.summary.trim();
  }
  return undefined;
}

function parseTimestamp(obj: unknown, paths: readonly string[], fallbackMs: number): number {
  for (const path of paths) {
    const raw = getByPath(obj, path);
    if (typeof raw === "number" && Number.isFinite(raw)) {
      return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === "string" && raw.trim()) {
      const numeric = Number(raw);
      if (Number.isFinite(numeric)) {
        return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric);
      }
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return fallbackMs;
}

function extractUsage(obj: unknown, paths: readonly string[]): ObservedUsage | undefined {
  for (const path of paths) {
    const raw = getByPath(obj, path);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const inputTokens = numberField(record, ["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"]);
    const outputTokens = numberField(record, ["output_tokens", "outputTokens", "completion_tokens", "completionTokens"]);
    const cachedInputTokens = numberField(record, [
      "cached_input_tokens",
      "cachedInputTokens",
      "cache_read_input_tokens",
      "cacheReadInputTokens",
    ]);
    const totalTokens = numberField(record, ["total_tokens", "totalTokens"]);
    if (
      inputTokens !== undefined
      || outputTokens !== undefined
      || cachedInputTokens !== undefined
      || totalTokens !== undefined
    ) {
      return {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      };
    }
  }
  return undefined;
}

function numberField(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function generationForStat(fileStat: { mtimeMs: number; size: number }): string {
  return `${Math.trunc(fileStat.mtimeMs)}:${fileStat.size}`;
}

function resolveNativeType(record: unknown, typeFields: readonly string[]): string {
  const direct = firstString(record, typeFields);
  if (!direct) return "unknown";
  // When an envelope uses a generic outer type (like "event_msg" or "response_item"),
  // include payload.type if available so the drift meter reports the exact subtype.
  const payloadType = getByPath(record, "payload.type");
  if (typeof payloadType === "string" && payloadType.trim() && payloadType.trim() !== direct) {
    return `${direct}:${payloadType.trim()}`;
  }
  return direct;
}

function classifyKind(
  nativeType: string,
  kindMap: Readonly<Record<string, ObservedEventKind>>,
): ObservedEventKind {
  const direct = kindMap[nativeType];
  if (direct) return direct;
  const colonIdx = nativeType.indexOf(":");
  if (colonIdx !== -1) {
    const suffix = nativeType.slice(colonIdx + 1);
    if (kindMap[suffix]) return kindMap[suffix]!;
  }
  return "other";
}

function extractSummary(
  record: unknown,
  nativeType: string,
  summaryFields: readonly string[],
): string {
  for (const path of summaryFields) {
    const candidate = extractTextFromValue(getByPath(record, path));
    if (candidate) return clampSummaryBytes(candidate, MAX_OBSERVED_SUMMARY_BYTES);
  }
  return clampSummaryBytes(nativeType, MAX_OBSERVED_SUMMARY_BYTES);
}

/**
 * Create a completely data-driven, read-only JSONL observe port with exact
 * byte-offset `rawRef` pointers, SHA-256 + file-generation stale detection,
 * and automatic `kind: "other"` drift classification for unknown native types.
 */
export function createJsonlObservePort(spec: JsonlObserverSpec): HarnessObservePort {
  const extensions = new Set(
    (spec.extensions ?? DEFAULT_EXTENSIONS).map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`)),
  );
  const typeFields = spec.typeFields ?? DEFAULT_TYPE_FIELDS;
  const timestampFields = spec.timestampFields ?? DEFAULT_TIMESTAMP_FIELDS;
  const summaryFields = spec.summaryFields ?? DEFAULT_SUMMARY_FIELDS;
  const modelFields = spec.modelFields ?? DEFAULT_MODEL_FIELDS;
  const usageFields = spec.usageFields ?? DEFAULT_USAGE_FIELDS;
  const kindMap: Record<string, ObservedEventKind> = {
    ...DEFAULT_KIND_MAP,
    ...(spec.kindMap ?? {}),
  };

  return {
    supportsFile(filePath: string): boolean {
      return extensions.has(extname(filePath).toLowerCase());
    },

    async observe(target: ObserveTarget): Promise<ObserveResult> {
      if (!target.path) {
        return {
          events: [],
          parseErrors: [{ source: "<memory>", message: "observe target requires a file path" }],
          drift: new DriftMeter().snapshot(),
        };
      }
      const filePath = target.path;
      const [fileStat, buffer] = await Promise.all([stat(filePath), readFile(filePath)]);
      const generation = generationForStat(fileStat);
      const startByteOffset = target.cursor ? Math.max(0, Number.parseInt(target.cursor, 10) || 0) : 0;
      const limit = target.limit && target.limit > 0 ? target.limit : Number.POSITIVE_INFINITY;

      const events: ObservedHarnessEvent[] = [];
      const parseErrors: ObserveParseError[] = [];
      const drift = new DriftMeter();

      let offset = startByteOffset;
      let lineNumber = 1;
      // Count skipped lines if resuming from a byte cursor.
      for (let i = 0; i < Math.min(startByteOffset, buffer.length); i += 1) {
        if (buffer[i] === 0x0a) lineNumber += 1;
      }

      while (offset < buffer.length && events.length < limit) {
        const newlineIndex = buffer.indexOf(0x0a, offset);
        const lineEnd = newlineIndex === -1 ? buffer.length : newlineIndex;
        let trimmedEnd = lineEnd;
        if (trimmedEnd > offset && buffer[trimmedEnd - 1] === 0x0d) {
          trimmedEnd -= 1;
        }
        const byteLength = trimmedEnd - offset;
        const nextOffset = newlineIndex === -1 ? buffer.length : newlineIndex + 1;

        if (byteLength > 0) {
          const slice = buffer.subarray(offset, trimmedEnd);
          const rawLine = slice.toString("utf8");
          if (rawLine.trim().length > 0) {
            try {
              const parsed: unknown = JSON.parse(rawLine);
              const nativeType = resolveNativeType(parsed, typeFields);
              const kind = classifyKind(nativeType, kindMap);
              const ts = parseTimestamp(parsed, timestampFields, Math.trunc(fileStat.mtimeMs));
              const summary = extractSummary(parsed, nativeType, summaryFields);
              const model = firstString(parsed, modelFields);
              const usage = extractUsage(parsed, usageFields);
              const rawRef: AdapterRawRef = {
                adapterId: spec.adapterId,
                kind: "jsonl",
                locator: {
                  path: filePath,
                  byteOffset: offset,
                  byteLength,
                  line: lineNumber,
                },
                sha256: sha256Hex(slice),
                generation,
              };
              const event: ObservedHarnessEvent = {
                cursor: String(nextOffset),
                ts,
                kind,
                summary,
                ...(model ? { model } : {}),
                ...(usage ? { usage } : {}),
                nativeType,
                rawRef,
              };
              events.push(event);
              drift.record(event);
            } catch (error) {
              parseErrors.push({
                source: filePath,
                line: lineNumber,
                offset,
                message: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }

        offset = nextOffset;
        lineNumber += 1;
      }

      return {
        events,
        nextCursor: String(offset),
        parseErrors,
        drift: drift.snapshot(),
      };
    },

    async resolveRawRef(ref: AdapterRawRef): Promise<RawRefResolution> {
      if (ref.adapterId !== spec.adapterId) {
        return {
          ok: false,
          reason: "adapter_mismatch",
          detail: `expected adapterId "${spec.adapterId}", received "${ref.adapterId}"`,
        };
      }
      const filePath = typeof ref.locator.path === "string" ? ref.locator.path : "";
      const byteOffset = typeof ref.locator.byteOffset === "number" ? ref.locator.byteOffset : -1;
      const byteLength = typeof ref.locator.byteLength === "number" ? ref.locator.byteLength : -1;
      if (!filePath || byteOffset < 0 || byteLength <= 0) {
        return {
          ok: false,
          reason: "not_found",
          detail: "invalid jsonl rawRef locator",
        };
      }

      let fileStat: { mtimeMs: number; size: number };
      try {
        fileStat = await stat(filePath);
      } catch {
        return { ok: false, reason: "not_found", detail: `file not found: ${filePath}` };
      }

      const currentGeneration = generationForStat(fileStat);
      if (ref.generation !== undefined && String(ref.generation) !== currentGeneration) {
        return {
          ok: false,
          reason: "stale",
          detail: `file generation changed (${String(ref.generation)} -> ${currentGeneration})`,
        };
      }
      if (byteOffset + byteLength > fileStat.size) {
        return {
          ok: false,
          reason: "stale",
          detail: `byte range [${byteOffset}, ${byteOffset + byteLength}) exceeds file size ${fileStat.size}`,
        };
      }

      const handle = await open(filePath, "r");
      try {
        const buf = Buffer.alloc(byteLength);
        const { bytesRead } = await handle.read(buf, 0, byteLength, byteOffset);
        if (bytesRead !== byteLength) {
          return {
            ok: false,
            reason: "stale",
            detail: `short read (${bytesRead}/${byteLength} bytes)`,
          };
        }
        const actualSha256 = sha256Hex(buf);
        if (actualSha256 !== ref.sha256) {
          return {
            ok: false,
            reason: "stale",
            detail: `sha256 mismatch (${ref.sha256} != ${actualSha256})`,
          };
        }
        const rawText = buf.toString("utf8");
        try {
          return {
            ok: true,
            content: JSON.parse(rawText),
            sha256: actualSha256,
            generation: currentGeneration,
          };
        } catch {
          return {
            ok: true,
            content: rawText,
            sha256: actualSha256,
            generation: currentGeneration,
          };
        }
      } finally {
        await handle.close();
      }
    },
  };
}
