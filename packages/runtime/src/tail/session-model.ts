import type {
  DiscoveredTranscript,
  ParsedTailEvents,
  TailContext,
  TailEvent,
  TranscriptSource,
} from "./types.js";

/**
 * The model a harness session runs, read from what its transcript records.
 *
 * Each harness writes the model in a different place: Claude on every
 * assistant line (`message.model`), Codex once per turn (`turn_context`),
 * OpenCode on each message (`modelID`), Grok as `model_id`, Devin as
 * `model_name`. Events that carry none inherit the latest model seen for
 * their session, so a reply after a Codex turn context still names it.
 */

const SESSION_MODEL_LIMIT = 2_000;
const STATE_KEY = "__sessionModel";

/** Latest model per `${source}\0${sessionId}`, newest last. */
const latestSessionModels = new Map<string, string>();

function sessionKey(source: string, sessionId: string | null | undefined): string | null {
  const id = sessionId?.trim();
  return id ? `${source}\u0000${id}` : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function modelString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // Claude writes `<synthetic>` on turns it made up itself (errors, interrupts).
  if (!trimmed || trimmed === "<synthetic>") return null;
  return trimmed;
}

/** The model named by one parsed transcript record, when it names one. */
export function modelFromTailRaw(raw: unknown): string | null {
  const obj = record(raw);
  if (!obj) return null;

  // Claude (and Pi/Kimi-style) `{ message: { model } }`; OpenCode `{ message: { modelID } }`.
  const message = record(obj.message);
  if (message) {
    const fromMessage = modelString(message.model)
      ?? modelString(message.modelID)
      ?? modelString(record(message.model)?.modelID);
    if (fromMessage) return fromMessage;
  }

  // Codex carries the turn's model in `turn_context` and `token_usage_record` payloads.
  if (obj.type === "turn_context" || obj.type === "token_usage_record") {
    const fromPayload = modelString(record(obj.payload)?.model);
    if (fromPayload) return fromPayload;
  }

  return modelString(obj.model_id)
    ?? modelString(obj.current_model_id)
    ?? modelString(obj.model_name)
    ?? modelString(obj.modelID)
    ?? modelString(obj.model);
}

function rememberSessionModel(key: string, model: string): void {
  if (latestSessionModels.get(key) === model) return;
  latestSessionModels.delete(key);
  latestSessionModels.set(key, model);
  while (latestSessionModels.size > SESSION_MODEL_LIMIT) {
    const oldest = latestSessionModels.keys().next().value;
    if (oldest === undefined) break;
    latestSessionModels.delete(oldest);
  }
}

/** Record that a session's transcript names this model. */
export function rememberTranscriptModel(
  source: string,
  sessionId: string,
  model: string,
  transcript?: DiscoveredTranscript,
): void {
  const key = sessionKey(source, sessionId);
  if (key) rememberSessionModel(key, model);
  if (transcript) transcript.model = model;
}

/** The latest model seen for a session, if any event named one. */
export function latestTailSessionModel(source: string, sessionId: string | null | undefined): string | null {
  const key = sessionKey(source, sessionId);
  return key ? latestSessionModels.get(key) ?? null : null;
}

/**
 * Give each event the model its line names, else the latest model seen for its
 * session in this parse pass (`state`) or earlier. Mutates nothing it was given.
 */
export function stampSessionModels(
  events: readonly TailEvent[],
  ctx?: Pick<TailContext, "state" | "transcript">,
): TailEvent[] {
  const state = ctx?.state;
  return events.map((event) => {
    const key = sessionKey(event.source, event.sessionId);
    const named = modelFromTailRaw(event.raw) ?? modelString(event.model);
    if (named) {
      if (state) state[STATE_KEY] = named;
      rememberTranscriptModel(event.source, event.sessionId, named, ctx?.transcript);
      return event.model === named ? event : { ...event, model: named };
    }
    const inherited = (typeof state?.[STATE_KEY] === "string" ? state[STATE_KEY] as string : null)
      ?? (key ? latestSessionModels.get(key) ?? null : null);
    return inherited ? { ...event, model: inherited } : event;
  });
}

function stampParsed(parsed: ParsedTailEvents, ctx: TailContext): ParsedTailEvents {
  if (!parsed) return parsed;
  if (Array.isArray(parsed)) return stampSessionModels(parsed, ctx);
  return stampSessionModels([parsed], ctx)[0] ?? null;
}

/** Wrap a source so every event it parses carries its session's model. */
export function withSessionModels<S extends TranscriptSource<ParsedTailEvents>>(source: S): S {
  const wrapped: TranscriptSource<ParsedTailEvents> = {
    ...source,
    parseLine(line, ctx) {
      return stampParsed(source.parseLine(line, ctx), ctx);
    },
  };
  if (source.parseFile) {
    const parseFile = source.parseFile.bind(source);
    wrapped.parseFile = (text, ctx) => stampParsed(parseFile(text, ctx), ctx);
  }
  if (source.parseStore) {
    const parseStore = source.parseStore.bind(source);
    wrapped.parseStore = async ctx => stampParsed(await parseStore(ctx), ctx);
  }
  // Keep methods that read `this` bound to the original object.
  wrapped.discoverProcesses = source.discoverProcesses.bind(source);
  wrapped.discoverTranscripts = source.discoverTranscripts.bind(source);
  if (source.findTranscript) wrapped.findTranscript = source.findTranscript.bind(source);
  if (source.discoveryAvailability) wrapped.discoveryAvailability = source.discoveryAvailability.bind(source);
  return wrapped as S;
}

/** Fill each discovered transcript's `model` from the latest one seen for its session. */
export function joinSessionModels(transcripts: DiscoveredTranscript[]): DiscoveredTranscript[] {
  if (latestSessionModels.size === 0) return transcripts;
  return transcripts.map((transcript) => {
    const model = latestTailSessionModel(transcript.source, transcript.sessionId);
    return model && transcript.model !== model ? { ...transcript, model } : transcript;
  });
}

export function resetSessionModelsForTest(): void {
  latestSessionModels.clear();
}
