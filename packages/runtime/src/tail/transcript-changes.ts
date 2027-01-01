// Already active readers may see a previously idle writer before the
// platform reports the directory change. A hint never starts a tail reader.
const listeners = new Set<(path: string) => void>();

export function onTranscriptChange(handle: (path: string) => void) {
  listeners.add(handle);
  return () => { listeners.delete(handle); };
}

export function reportTranscriptChange(path: string) {
  for (const listener of listeners) listener(path);
}
