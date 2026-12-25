import type { SpineChangeEntry, SpineCollection, SpineHead } from "./types.js";

const encoder = new TextEncoder();

/** The one text of a change frame, whether its JSON comes from a stored row or from an entry. */
export function sseChangeText(storeEpoch: number, seq: number, json: string): string {
  return `id: ${storeEpoch}:${seq}\nevent: change\ndata: ${json}\n\n`;
}

/**
 * One change as the exact JSON that `/v1/changes` and the change stream send.
 * Subscribers at the same cursor share one instance, so its row is joined and
 * encoded once for all of them. Nothing may write to `frame` or `entry`.
 */
export class SpineWireChange {
  private encoded: Uint8Array | undefined;
  private parsed: SpineChangeEntry | undefined;

  constructor(
    readonly seq: number,
    readonly coll: SpineCollection,
    readonly json: string,
    private readonly storeEpoch: number,
  ) {}

  get frame(): Uint8Array {
    return this.encoded ??= encoder.encode(sseChangeText(this.storeEpoch, this.seq, this.json));
  }

  /** The change as an object, for a filter that has to look inside it. */
  get entry(): SpineChangeEntry {
    return this.parsed ??= JSON.parse(this.json) as SpineChangeEntry;
  }
}

export type SpineWirePage = {
  head: SpineHead;
  changes: readonly SpineWireChange[];
  lastSeq: number;
  hasMore: boolean;
  /** UTF-8 size of `changesPageJson(page)`. */
  bytes: number;
};

/** The body of `GET /v1/changes`. */
export function changesPageJson({ changes, lastSeq, hasMore, head }: SpineWirePage): string {
  return `{"changes":[${changes.map((change) => change.json).join(",")}],"lastSeq":${lastSeq},"hasMore":${hasMore},"head":${JSON.stringify(head)}}`;
}
