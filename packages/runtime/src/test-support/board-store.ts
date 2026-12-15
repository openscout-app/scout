import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSpineKernel } from "../spine/index.js";
import { SpineBrokerStore } from "../spine-broker-store.js";
import { normalizeBrokerJournalEntries, type BrokerJournalEntry } from "../broker-mutations.js";

/** One private Spine database per board test. The hook can observe or reject a batch before commit. */
export function boardTestStore(beforeCommit?: (entries: BrokerJournalEntry[]) => void) {
  const dir = mkdtempSync(join(tmpdir(), "scout-board-"));
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_board" });
  onTestFinished(() => {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const store = new SpineBrokerStore({ kernel, aux: null });
  const commitEntries: typeof store.commitEntries = (input, apply, options) => {
    beforeCommit?.(normalizeBrokerJournalEntries(input));
    return store.commitEntries(input, apply, options);
  };
  return { runWrite: store.runWrite, commitEntries };
}
