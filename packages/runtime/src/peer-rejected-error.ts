import type { PeerRejectionRecord } from "@openscout/protocol";

/**
 * Peer broker responded but rejected the request (HTTP non-2xx).
 * Originator outbox treats 5xx as retry-able and 4xx as terminal.
 */
export class PeerRejectedError extends Error {
  override readonly name = "PeerRejectedError";
  /** Set once the sender has compared the refusal with both machines' builds. */
  rejection?: PeerRejectionRecord;

  constructor(
    message: string,
    readonly url: string,
    readonly status: number,
    readonly statusText: string,
    /** Raw answer, bounded but not redacted. Show `readPeerErrorBody` output instead. */
    readonly body?: string,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return this.status >= 500;
  }
}
