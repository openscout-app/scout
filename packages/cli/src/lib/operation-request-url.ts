import type { OperationDefinition } from "@openscout/runtime/operations";

/**
 * Serialize a GET operation's validated input object into query parameters.
 * Arrays serialize as repeated query keys (or JSON for object arrays); objects
 * serialize as compact JSON strings.
 */
export function buildOperationRequestUrl(
  operation: OperationDefinition<any, any>,
  input: Record<string, unknown>,
): string {
  if (operation.method !== "GET") return operation.path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      const hasObjects = value.some((item) => item !== null && typeof item === "object");
      if (hasObjects) {
        params.append(key, JSON.stringify(value));
      } else {
        for (const item of value) {
          if (item !== undefined) params.append(key, String(item));
        }
      }
      continue;
    }
    if (value !== null && typeof value === "object") {
      params.set(key, JSON.stringify(value));
      continue;
    }
    params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `${operation.path}?${query}` : operation.path;
}
