// The rollout uses snake_case. The app server uses camelCase except for
// frame channels, and its schema exporter still spells some fields both ways.
import { classifyCodexPrompt } from "./prompt-markup.js";

type RecordValue = Record<string, unknown>;
export type Speech = { role: "user" | "assistant"; text: string; id: string };
type RealtimeItem =
  | { kind: "start" | "close" }
  | { kind: "speech"; speech: Speech }
  | { kind: "promotion"; itemId: string; turnId: string; presentation: string }
  | { kind: "input"; itemId: string; turnId?: string; sources: string[] };

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function recordValue(value: unknown): RecordValue | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

export function decodeRealtimeItem(item: RecordValue): RealtimeItem | undefined {
  const id = stringValue(item.id);
  const turnId = stringValue(item.turnId ?? item.turn_id);
  switch (item.type) {
    case "realtime_session_started":
    case "realtimeSessionStarted":
      return { kind: "start" };
    case "realtime_session_closed":
    case "realtimeSessionClosed":
      return { kind: "close" };
    case "transcript_segment":
    case "transcriptSegment":
    case "frame": {
      const channels = recordValue(item.channels);
      const voice = item.type === "frame" ? recordValue(channels?.voice_transcript ?? channels?.voiceTranscript) : item;
      const role = voice?.role;
      if (id && (role === "user" || role === "assistant") && typeof voice?.text === "string") {
        return { kind: "speech", speech: { role, text: voice.text, id } };
      }
      return;
    }
    case "bem_item_promoted":
    case "bemItemPromoted": {
      const itemId = stringValue(item.itemId ?? item.item_id);
      const presentation = stringValue(recordValue(item.presentation)?.type);
      if (!turnId || !itemId || !presentation) return;
      switch (presentation) {
        case "inline_markdown": case "inlineMarkdown":
          return { kind: "promotion", itemId, turnId, presentation: "inlineMarkdown" };
        case "whole_item": case "wholeItem":
        case "inline_visualization": case "inlineVisualization":
          return { kind: "promotion", itemId, turnId, presentation };
        default:
          return;
      }
    }
    case "turn_input_accepted":
    case "turnInputAccepted":
    case "session_input_saved":
    case "sessionInputSaved": {
      const itemId = stringValue(item.inputItemId ?? item.input_item_id);
      const sources = item.sourceEventIds ?? item.source_event_ids;
      if (itemId && Array.isArray(sources) && sources.every(id => typeof id === "string")) {
        return { kind: "input", itemId, turnId, sources };
      }
      return;
    }
  }
}

const INLINE = "::codex-realtime-inline{}";
const MARKERS = ["[STATUS]", "[COMPLETE]"];

// Never scan message bodies for directives. Only a leading envelope can
// belong to the backing agent. Leave fences, quotes and examples alone.
function envelope(text: string) {
  const marker = MARKERS.find(prefix => text.startsWith(prefix) && /^\s/u.test(text.slice(prefix.length)));
  const body = marker ? text.slice(marker.length).trimStart() : text;
  const inline = body.startsWith(INLINE + "\n") || body.startsWith(INLINE + "\r\n");
  return { marker, inline, body: inline ? body.slice(INLINE.length).trimStart() : body };
}

export type VoiceProjection = { kind: "activity" | "inline"; text: string };

// One instance per transcript reader. Item identity, never equal speech text,
// distinguishes a repeat from a second observation of the same utterance.
export class CodexRealtime {
  private readonly spoken = new Map<string, Speech["role"]>();
  private readonly inputs = new Map<string, boolean>();
  private readonly promotions = new Map<string, string>();
  private voiceTurn?: string;
  private recentSpeech = false;
  private recentUser = false;

  get hasSpeech(): boolean {
    return this.spoken.size > 0;
  }

  observe(item: RealtimeItem, turnId?: string): Speech | undefined {
    switch (item.kind) {
      case "start":
        this.spoken.clear();
        this.inputs.clear();
        this.promotions.clear();
        this.boundary();
        break;
      case "close":
        this.boundary();
        break;
      case "speech": {
        const speech = item.speech;
        if (!speech.text.trim() || this.spoken.has(speech.id)) return;
        this.spoken.set(speech.id, speech.role);
        this.recentSpeech = true;
        if (turnId) this.voiceTurn = turnId;
        if (speech.role === "user") this.recentUser = true;
        return speech;
      }
      case "input":
        this.inputs.set(item.itemId, item.sources.some(id => this.spoken.get(id) === "user")
          && item.sources.every(id => this.spoken.has(id)));
        if (item.turnId) this.voiceTurn = item.turnId;
        break;
      case "promotion":
        if (item.presentation === "inlineMarkdown") {
          this.promotions.set(item.itemId, item.turnId);
          this.voiceTurn = item.turnId;
        }
        break;
    }
  }

  boundary(): void {
    this.recentSpeech = false;
    this.recentUser = false;
    this.voiceTurn = undefined;
  }

  // A hand-off may be the only surviving copy of the operator's words.
  // Older writers omit input ids, but still wrap the delegated prompt.
  user(text: string, id?: string, turnId?: string): string | undefined {
    const wrapped = text.startsWith("<realtime_delegation>") && text.endsWith("</realtime_delegation>");
    const covered = id ? this.inputs.get(id) : undefined;
    if (!wrapped && covered === undefined) {
      this.boundary();
      return;
    }
    const sameTurn = !turnId || !this.voiceTurn || this.voiceTurn === turnId;
    if (turnId) this.voiceTurn = turnId;
    if (covered ?? (sameTurn && this.recentUser)) return "";
    return wrapped ? classifyCodexPrompt(text).words : text;
  }

  // A promotion can arrive between a streamed prefix and item/completed.
  // Defer only potential envelopes. Ordinary messages keep streaming.
  holdPrefix(text: string, turnId?: string): boolean {
    const start = text.trimStart();
    const { marker, inline } = envelope(start);
    const active = this.recentSpeech || (turnId && this.voiceTurn === turnId);
    if (!start) return !!active;
    if (INLINE.startsWith(start) || inline || MARKERS.some(prefix => prefix.startsWith(start))) return true;
    return !!marker && (!!active || INLINE.startsWith(start.slice(marker.length).trimStart()));
  }

  assistant(text: string, id?: string, turnId?: string): VoiceProjection | undefined {
    const { marker, inline, body } = envelope(text);
    if (!body) return;
    const promoted = id ? this.promotions.get(id) : undefined;
    // Legacy agent_message mirrors have no id. Only consider one in a
    // turn that actually promoted Markdown, and only with its exact header.
    if (inline && (promoted ? !turnId || turnId === promoted
      : !id && turnId && [...this.promotions.values()].includes(turnId))) {
      return { kind: "inline", text: body };
    }
    if (marker && !inline && (turnId ? this.voiceTurn === turnId : this.recentSpeech)) {
      return { kind: "activity", text: body };
    }
  }
}
