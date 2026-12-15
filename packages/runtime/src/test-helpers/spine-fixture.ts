import { afterEach } from "bun:test";
import { dirname, join } from "node:path";
import { openSpineKernel } from "../spine/index.js";
import { SpineBrokerStore } from "../spine-broker-store.js";
import { SQLiteControlPlaneStore } from "../sqlite-store.js";
import { normalizeBrokerJournalEntries, type BrokerJournalEntry, type BrokerDurableStoreLike } from "../broker-mutations.js";

export type { BrokerJournalEntry };
const open = new Set<SpineFixture>();
afterEach(() => {
  for (const fixture of open) fixture.close();
});

/** Real broker databases, with a commit observer for assertions about write counts. */
export class SpineFixture extends SpineBrokerStore {
  private readonly shutdown: () => void;
  readonly readEntries: () => BrokerJournalEntry[];
  constructor(path: string) {
    const root = dirname(path);
    const kernel = openSpineKernel({ dbPath: join(root, "spine.sqlite"), nodeId: "test" });
    const aux = new SQLiteControlPlaneStore(join(root, "control-plane.sqlite"), { auxOnly: true });
    const observed: BrokerJournalEntry[] = [];
    super({ kernel, aux, eventPublisher: { notifyCommitted(batch) { observed.push(...batch); } } });
    this.readEntries = () => observed.slice();
    this.shutdown = () => { kernel.close(); aux.close(); };
    open.add(this);
  }
  close() { if (open.delete(this)) this.shutdown(); }
  snapshot() { return this.hydrateWorkingSnapshot(); }
  appendEntries(entries: BrokerJournalEntry | BrokerJournalEntry[]) {
    return this.commitEntries(entries, async () => {});
  }
}

/** Inject a failure or capture an atomic batch while retaining real writer serialization. */
export class TestWriter implements BrokerDurableStoreLike {
  readonly runWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = this.durableWriteQueue.then(work, work);
    this.durableWriteQueue = next.then(() => undefined, () => undefined);
    return next;
  };
  private durableWriteQueue = Promise.resolve();
  constructor(private deps: {
    journal: { appendEntries(entries: BrokerJournalEntry[]): Promise<BrokerJournalEntry[]> };
    projection?: { applyEntries(entries: BrokerJournalEntry[]): Promise<unknown> };
    threadEvents?: unknown;
  }) {}
  readonly commitEntries: BrokerDurableStoreLike["commitEntries"] = async (input, apply) => {
    const batch = await this.deps.journal.appendEntries(normalizeBrokerJournalEntries(input));
    await apply(batch);
    await this.applyProjectedEntries(batch);
    return batch;
  };
  readonly applyProjectedEntries = async (input: BrokerJournalEntry | BrokerJournalEntry[]) => {
    await this.deps.projection?.applyEntries(normalizeBrokerJournalEntries(input));
  };
  async flushProjectedEntries() { await this.durableWriteQueue; }
}
