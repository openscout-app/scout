/**
 * Which Work card of a chat is the newest one that is on screen.
 *
 * A host opens one card per tool call, so a chat that sends five asks holds
 * five cards. Only the newest lists the chat's work; an older card folds away
 * once the newest lists its task. Each card reports itself when it refreshes,
 * so a card that never rendered cannot hide one that did. The registry is in
 * memory: after a restart the cards report again and settle the same way.
 */
import type { LedgerRow } from "./ledger-row.ts";

export type LedgerPlace = "newest" | "solo" | "superseded";
export type LedgerCardRef = {
  flightId: string;
  /** When the tool result that opened the card was made. It orders the cards of a chat. */
  at: number;
};

export type LedgerNoteEntry = {
  key: string;
  chat: string | null;
  requesterId: string | null;
  at: number;
  row: LedgerRow;
};

type Entry = LedgerCardRef & { seenAt: number; flights: ReadonlySet<string> };

/** A newer card that has not reported for this long no longer hides older ones. */
export const LEDGER_CARD_LEASE_MS = 10 * 60_000;
const NOTE_TTL_MS = 30 * 60_000;
const MAX_CHATS = 200;
const MAX_CARDS = 60;
const MAX_NOTES = 240;

const keyOf = (card: LedgerCardRef) => `${card.at}:${card.flightId}`;
const isNewer = (a: LedgerCardRef, b: LedgerCardRef) => a.at > b.at || (a.at === b.at && a.flightId > b.flightId);

export class LedgerCards {
  private readonly chats = new Map<string, Map<string, Entry>>();
  private readonly chatOf = new Map<string, string>();
  private readonly notes = new Map<string, LedgerNoteEntry>();

  /** Records a flightless delivery (FYI, steer, cancel, notification) so consecutive cards in one chat stack cleanly. */
  recordNote(entry: LedgerNoteEntry): void {
    this.notes.delete(entry.key);
    this.notes.set(entry.key, entry);
    for (const [key, item] of this.notes) {
      if (this.notes.size <= MAX_NOTES && entry.at - item.at <= NOTE_TTL_MS) break;
      this.notes.delete(key);
    }
  }

  note(key: string, now = Date.now()): LedgerNoteEntry | null {
    const entry = this.notes.get(key) ?? null;
    if (!entry) return null;
    if (now - entry.at > NOTE_TTL_MS) {
      this.notes.delete(key);
      return null;
    }
    return entry;
  }

  notesForChat(chat: string, now = Date.now()): LedgerNoteEntry[] {
    const out: LedgerNoteEntry[] = [];
    for (const [key, entry] of this.notes) {
      if (now - entry.at > NOTE_TTL_MS) {
        this.notes.delete(key);
        continue;
      }
      if (entry.chat === chat) out.push(entry);
    }
    return out.sort((a, b) => b.at - a.at || (b.key > a.key ? 1 : -1));
  }

  /** Reports a card and says where it stands in its chat. */
  place(chat: string, card: LedgerCardRef, now = Date.now()): LedgerPlace {
    const cards = this.chats.get(chat) ?? new Map<string, Entry>();
    // Re-inserting keeps both maps in last-seen order, so trimming drops the longest silent.
    this.chats.delete(chat);
    this.chats.set(chat, cards);
    const key = keyOf(card);
    const flights = cards.get(key)?.flights ?? new Set<string>();
    cards.delete(key);
    cards.set(key, { flightId: card.flightId, at: card.at, seenAt: now, flights });
    this.chatOf.set(key, chat);
    this.trim();

    let newest: Entry | null = null;
    for (const entry of cards.values()) {
      if (now - entry.seenAt > LEDGER_CARD_LEASE_MS || !isNewer(entry, card)) continue;
      if (!newest || isNewer(entry, newest)) newest = entry;
    }
    if (!newest) return "newest";
    return newest.flights.has(card.flightId) ? "superseded" : "solo";
  }

  /** The place of a card that reported before, without reading its task again. */
  placeKnown(card: LedgerCardRef, now = Date.now()): LedgerPlace | null {
    const chat = this.chatOf.get(keyOf(card));
    return chat ? this.place(chat, card, now) : null;
  }

  /** Records which tasks a card lists. */
  lists(chat: string, card: LedgerCardRef, flights: Iterable<string>): void {
    const entry = this.chats.get(chat)?.get(keyOf(card));
    if (entry) entry.flights = new Set(flights);
  }

  private trim(): void {
    for (const [chat, cards] of this.chats) {
      if (this.chats.size <= MAX_CHATS) break;
      for (const key of cards.keys()) this.chatOf.delete(key);
      this.chats.delete(chat);
    }
    for (const cards of this.chats.values()) {
      for (const key of cards.keys()) {
        if (cards.size <= MAX_CARDS) break;
        cards.delete(key);
        this.chatOf.delete(key);
      }
    }
  }
}
