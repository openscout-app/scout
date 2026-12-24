// Both the append path and storage maintenance must agree about active keys.
export function spoolSessionKey(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, "_");
  return cleaned.slice(0, 96) || "default";
}
