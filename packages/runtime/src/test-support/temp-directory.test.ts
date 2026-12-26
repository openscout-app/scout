import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { testTempDir } from "./temp-directory.js";

test("a peer test leaves no identity, TLS or SQLite fixtures behind", async () => {
  const root = testTempDir("scout-fixtures-");
  const file = join(import.meta.dir, "../mesh-peer-client.test.ts");
  const sample = "a card cached before the peer changed keys";
  const run = await Bun.$`${process.execPath} test ${file} -t ${sample}`
    .env({ ...process.env, TMPDIR: root, TMP: root, TEMP: root })
    .quiet();
  expect(run.stderr.toString()).toContain(sample);
  expect(readdirSync(root).filter(name => name.startsWith("openscout-"))).toEqual([]);
}, 15_000);
