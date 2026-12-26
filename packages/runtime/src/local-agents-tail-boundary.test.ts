import { expect, test } from "bun:test";
import { resolve, sep } from "node:path";

test("local agents do not eagerly load the tail engine or transcript sources", async () => {
  const entry = resolve(import.meta.dir, "local-agents.ts");
  const result = await Bun.build({ entrypoints: [entry], target: "bun", splitting: true, metafile: true });
  // Bun resolves workspace packages and erases type-only imports for us.
  type Inputs = Record<string, { imports: { kind: string; path: string }[] }>;
  const { inputs } = (result as unknown as { metafile: { inputs: Inputs } }).metafile;
  const root = Object.keys(inputs).find((path) => resolve(path) === entry);
  if (!root) throw new Error("Missing local-agents entry in build graph");
  const eager = new Set([root]);
  for (const path of eager) {
    for (const edge of inputs[path].imports) {
      if (edge.kind !== "dynamic-import" && inputs[edge.path]) eager.add(edge.path);
    }
  }
  const tail = resolve(import.meta.dir, "tail") + sep;
  expect([...eager].filter((path) => resolve(path).startsWith(tail))).toEqual([]);
});
