import { randomUUID } from "node:crypto";

/** One synchronous writer per view. Advance after commit, coalesce notices
 * in the same turn and rotate the epoch whenever the writer restarts. */
export class CommittedRevision {
  private readonly epoch = randomUUID();
  private generation = 0;
  private readonly readers = new Set<(revision: string) => void>();
  private queued = false;

  constructor(readonly heartbeatMs: number) {}

  stamp() { return this.epoch + "." + this.generation; }

  changed() {
    this.generation++;
    if (this.queued || !this.readers.size) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.publish();
    });
  }

  /** Reuse the runtime control stream beat. No timer or database read. */
  publish() {
    if (!this.readers.size) return;
    const revision = this.stamp();
    for (const send of this.readers) {
      try { send(revision); } catch { this.readers.delete(send); }
    }
  }

  watch(send: (revision: string) => void) {
    this.readers.add(send);
    return () => { this.readers.delete(send); };
  }
}
