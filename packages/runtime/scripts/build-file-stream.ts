import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const out = resolve(root, "dist/extensions/file-stream");
await mkdir(out + "/bin", { recursive: true });
const result = await Bun.build({ entrypoints: [root + "/src/tail/file-stream-cli.ts"], target: "bun",
  outdir: out + "/bin", naming: "scout-file-stream" });
if (!result.success) throw new AggregateError(result.logs);
for (const name of ["extension.json", "README.md"]) await copyFile(root + "/file-stream/" + name, out + "/" + name);
console.log(out);
