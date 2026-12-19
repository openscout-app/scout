type Context = {
  title: string | null;
  targetDisplayName: string | null;
  harness: string | null;
};

function text(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/** Receipts, flight lookups and tail updates can each supply part of the context. */
export function workContext(sc: Record<string, any>, previous: Context | null): Context {
  const flight = sc.flight;
  const meta = flight?.metadata;
  return {
    title: text(sc.title, flight?.title, meta?.title, previous?.title),
    targetDisplayName: text(sc.targetDisplayName, meta?.targetDisplayName, previous?.targetDisplayName),
    harness: text(sc.harness, meta?.dispatchAck?.harness, meta?.harness, previous?.harness),
  };
}
