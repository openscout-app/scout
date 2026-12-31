// OutboundBuffer — a fixed-size ring buffer of sequenced session events.
//
// Every event emitted by an adapter gets assigned a monotonic sequence number
// and stored in this buffer.  When a client reconnects, it provides its
// last-seen seq and the embedding runtime replays everything after that point.
// This gives us seamless reconnection without persistence.

import type { AgentSessionStreamEvent } from "./protocol/index.js";

// ---------------------------------------------------------------------------
// Sequenced event — a session event annotated with ordering metadata
// ---------------------------------------------------------------------------

export interface SequencedEvent {
  /** Monotonic sequence number (starts at 1, never resets within an epoch). */
  seq: number;
  /** Buffer epoch identifying this monotonic sequence timeline. */
  epoch?: string;
  /** The original session event. */
  event: AgentSessionStreamEvent;
  /** Unix epoch milliseconds when the event was buffered. */
  timestamp: number;
}

function defaultBufferEpoch(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `epoch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ---------------------------------------------------------------------------
// OutboundBuffer
// ---------------------------------------------------------------------------

const DEFAULT_CAPACITY = 500;

export class OutboundBuffer {
  /** Unique epoch identifying this buffer's monotonic sequence timeline. */
  readonly epoch: string;
  /** Fixed-size storage array. Slots are reused in a circular fashion. */
  private ring: SequencedEvent[];
  /** Maximum number of events the buffer can hold. */
  private capacity: number;
  /** Next sequence number to assign. */
  private count = 0;
  private nextSeq = 1;

  constructor(capacity: number = DEFAULT_CAPACITY, epoch: string = defaultBufferEpoch()) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 0xffffffff) {
      throw new Error("Buffer capacity must be at least 1");
    }
    this.epoch = epoch;
    this.capacity = capacity;
    this.ring = [];
  }

  /**
   * Push an event into the buffer, assigning it the next sequence number.
   * If the buffer is full, the oldest event is evicted.
   *
   * @returns The assigned sequence number.
   */
  push(event: AgentSessionStreamEvent): number {
    const seq = this.nextSeq++;
    const entry: SequencedEvent = {
      seq,
      epoch: this.epoch,
      event,
      timestamp: Date.now(),
    };

    this.ring[(seq - 1) % this.capacity] = entry;
    this.count = Math.min(this.count + 1, this.capacity);
    return seq;
  }

  /**
   * Return all buffered events whose seq is strictly greater than `afterSeq`,
   * in sequence order.
   *
   * - afterSeq = 0 returns everything in the buffer.
   * - afterSeq >= currentSeq returns an empty array.
   * - afterSeq older than the oldest buffered event returns everything available.
   */
  replay(afterSeq: number): SequencedEvent[] {
    const result: SequencedEvent[] = [];
    const start = Math.max(this.nextSeq - this.count, afterSeq + 1);
    for (let seq = start; seq < this.nextSeq; seq++) {
      result.push(this.ring[(seq - 1) % this.capacity]);
    }
    return result;
  }

  /**
   * Cursor-aware replay that returns `"resync"` when the epoch changed, `seq`
   * is ahead of `currentSeq()`, or required events were evicted from the ring.
   */
  replayFrom(cursor: { epoch: string; seq: number }): SequencedEvent[] | "resync" {
    if (cursor.epoch !== this.epoch) return "resync";
    if (!Number.isSafeInteger(cursor.seq) || cursor.seq < 0) return "resync";
    const current = this.currentSeq();
    if (cursor.seq > current) return "resync";
    if (cursor.seq === current) return [];
    const oldest = this.oldestSeq();
    if (oldest > 1 && cursor.seq < oldest - 1) return "resync";
    return this.replay(cursor.seq);
  }

  /** The highest sequence number that has been assigned (0 if empty). */
  currentSeq(): number {
    return this.nextSeq - 1;
  }

  /** The sequence number of the oldest buffered event (0 if empty). */
  oldestSeq(): number {
    return this.count ? this.nextSeq - this.count : 0;
  }

  /** Discard all buffered events. Sequence numbers are NOT reset. */
  clear(): void {
    this.ring = [];
    this.count = 0;
  }
}
