// Live wire fixture: replay is deliberately expired twice, then resumable.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { KernelTarget, Row } from "../target.js";

export default {
  start({ root, port }) {
    const db = new Database(join(root, "fixture.sqlite"));
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS log(seq INTEGER PRIMARY KEY, idem TEXT UNIQUE, collection TEXT, record TEXT)",
    );
    const rows = db.query("SELECT * FROM log ORDER BY seq").all() as {
      seq: number;
      idem: string;
      collection: string;
      record: string;
    }[];
    const clients = new Set<(frame: Uint8Array) => void>();
    const encoder = new TextEncoder();
    const frame = (seq: number) =>
      encoder.encode("id: epoch:" + seq + "\ndata: " + JSON.stringify({ seq, pad: "x".repeat(48000) }) + "\n\n");
    let resets = 0;
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      async fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname;
        const after = Number(url.searchParams.get("after"));
        if (path === "/v1/head") return Response.json({ seq: rows.length, storeEpoch: "epoch" });
        if (path === "/v1/changes/stream") {
          const last = req.headers.get("Last-Event-ID");
          if (last && last !== "epoch:" + after) return new Response(null, { status: 400 });
          if (last && resets < 2) return new Response(null, { status: resets++ ? 410 : 409 });
          let send: (data: Uint8Array) => void;
          const DirectStream = ReadableStream as unknown as new (
            source: Bun.DirectUnderlyingSource,
          ) => ReadableStream;
          const stream = new DirectStream({
            type: "direct",
            pull(controller) {
              let blocked = false;
              controller.write(": ready\n\n");
              for (const row of rows.slice(after)) controller.write(frame(row.seq));
              controller.flush();
              send = (data) => {
                if (blocked) {
                  clients.delete(send);
                  controller.end();
                  return;
                }
                const flushed = controller.write(data);
                if (typeof flushed !== "number") {
                  blocked = true;
                  flushed.then(
                    () => {
                      blocked = false;
                    },
                    () => clients.delete(send),
                  );
                }
              };
              clients.add(send);
            },
            cancel() {
              clients.delete(send);
            },
          });
          return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
        }
        if (path === "/v1/commands") {
          const { idem, collection, record } = (await req.json()) as {
            idem: string;
            collection: string;
            record: Row;
          };
          const old = rows.find((r) => r.idem === idem);
          if (old) return Response.json({ seq: old.seq, record: JSON.parse(old.record) });
          const seq = rows.length + 1;
          const body = JSON.stringify(record);
          db.run("INSERT INTO log VALUES(?,?,?,?)", [seq, idem, collection, body]);
          rows.push({ seq, idem, collection, record: body });
          const data = frame(seq);
          for (const send of clients) send(data);
          return Response.json({ seq, record });
        }
        const [, , collection, id] = path.split("/");
        if (id) {
          const row = rows.find(
            (r) => r.collection === collection && JSON.parse(r.record).id === decodeURIComponent(id),
          );
          return row ? Response.json(JSON.parse(row.record)) : new Response(null, { status: 404 });
        }
        const page = rows
          .slice(after)
          .filter((r) => collection === "changes" || r.collection === collection)
          .slice(-Number(url.searchParams.get("limit")));
        return Response.json(page.map((r) => JSON.parse(r.record)));
      },
    });
  },
} satisfies KernelTarget;
