import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSpineKernel } from "./index.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

type AckLine = {
  seq: number;
  idem: string;
  id: string;
  body: string;
  createdAt: number;
};

describe("Spine Hard Kernel — real SIGKILL crash-recovery torture test", () => {
  test("survives repeated kill -9 across writes with 0 lost acknowledged seqs and 0 duplicate idempotent commits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-spine-sigkill-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "spine.sqlite");
    const writerPath = join(import.meta.dir, "writer.ts");
    const workerScript = join(dir, "crash-worker.ts");

    // Seed the conversation first.
    const init = openSpineKernel({ dbPath, nodeId: "node_crash", synchronous: "FULL" });
    init.writer.commit({
      op: "conversation.put",
      idem: "conv_crash_init",
      record: {
        id: "conv_crash",
        kind: "channel",
        title: "Crash Room",
        visibility: "private",
        shareMode: "local",
        authorityNodeId: "node_crash",
      },
    });
    init.close();

    writeFileSync(
      workerScript,
      `
import { SpineWriter } from ${JSON.stringify(writerPath)};

const dbPath = process.argv[2]!;
const round = Number(process.argv[3]!);
const count = Number(process.argv[4]!);

const writer = new SpineWriter({ dbPath, nodeId: "node_crash", synchronous: "FULL" });
for (let i = 0; i < count; i += 1) {
  const idem = \`crash_r\${round}_i\${i}\`;
  const id = \`msg_r\${round}_i\${i}\`;
  const body = \`payload round \${round} item \${i}\`;
  const createdAt = 10000 + round * 1000 + i;
  const res = writer.commit({
    op: "message.post",
    idem,
    requesterId: "crash_worker",
    requestId: idem,
    record: {
      id,
      conversationId: "conv_crash",
      actorId: "crash_worker",
      originNodeId: "node_crash",
      class: "agent",
      body,
      visibility: "private",
      policy: "durable",
      createdAt,
    },
  });
  // Flush acknowledgement line strictly AFTER synchronous SQLite COMMIT returns.
  process.stdout.write(JSON.stringify({ seq: res.seq, idem, id, body, createdAt }) + "\\n");
}
writer.close();
`,
      "utf8",
    );

    const allAcked: AckLine[] = [];
    const ROUNDS = 8;

    for (let round = 0; round < ROUNDS; round += 1) {
      const child = Bun.spawn([process.execPath, workerScript, dbPath, String(round), "400"], {
        stdout: "pipe",
        stderr: "pipe",
      });

      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let ackedInRound = 0;
      const targetBeforeKill = 5 + (round * 3) % 12;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            allAcked.push(JSON.parse(line) as AckLine);
            ackedInRound += 1;
            if (ackedInRound === targetBeforeKill) {
              // Hard kill mid-burst right after an acknowledgement.
              child.kill("SIGKILL");
            }
          }
          nl = buf.indexOf("\n");
        }
      }

      await child.exited;
      expect(ackedInRound).toBeGreaterThanOrEqual(targetBeforeKill);

      // Reopen immediately after SIGKILL and assert zero lost acknowledged seqs + DB integrity.
      const recovered = openSpineKernel({ dbPath, nodeId: "node_crash", synchronous: "FULL" });
      try {
        const integrity = recovered.writer.db.query<{ integrity_check: string }>("PRAGMA integrity_check;").get();
        expect(integrity?.integrity_check).toBe("ok");

        for (const ack of allAcked) {
          const logRow = recovered.writer.db.query<{ seq: number; id: string }>(
            "SELECT seq, id FROM log WHERE seq = ?1",
          ).get(ack.seq);
          expect(logRow).not.toBeNull();
          expect(logRow!.id).toBe(ack.id);

          const msg = recovered.reader.get("message", ack.id).record;
          expect(msg).not.toBeNull();
          expect(msg!.body).toBe(ack.body);
        }
      } finally {
        recovered.close();
      }
    }

    // Final verification: replay every acknowledged idem and verify 0 duplicate commits.
    const finalKernel = openSpineKernel({ dbPath, nodeId: "node_crash", synchronous: "FULL" });
    try {
      const headBeforeReplay = finalKernel.reader.head();
      expect(allAcked.length).toBeGreaterThanOrEqual(40);

      for (const ack of allAcked) {
        const replayed = finalKernel.writer.commit({
          op: "message.post",
          idem: ack.idem,
          requesterId: "crash_worker",
          requestId: ack.idem,
          record: {
            id: ack.id,
            conversationId: "conv_crash",
            actorId: "crash_worker",
            originNodeId: "node_crash",
            class: "agent",
            body: ack.body,
            visibility: "private",
            policy: "durable",
            createdAt: ack.createdAt,
          },
        });
        expect(replayed.replayed).toBe(true);
        expect(replayed.seq).toBe(ack.seq);
      }

      const headAfterReplay = finalKernel.reader.head();
      expect(headAfterReplay.seq).toBe(headBeforeReplay.seq);

      // Verify log sequences are strictly increasing with zero duplicates.
      const seqs = finalKernel.writer.db.query<{ seq: number }>("SELECT seq FROM log ORDER BY seq ASC").all().map((r) => r.seq);
      for (let i = 1; i < seqs.length; i += 1) {
        expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
      }
    } finally {
      finalKernel.close();
    }
  });
});
