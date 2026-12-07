import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const LOOPBACK_PROOF_HEADER = "x-openscout-loopback-proof";
const SKEW_MS = 30_000;
export type LoopbackService = "mcp-events" | "shared-mcp";
type SignedRequest = { method: string; path: string; body?: Buffer | string };

/** Only sign direct local destinations. A proof must not follow a redirect. */
export function isLoopbackProofOrigin(url: URL): boolean {
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
    && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
}

function mac(key: string, service: LoopbackService, request: SignedRequest, ts: string, nonce: string): Buffer {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid loopback proof key");
  const digest = createHash("sha256").update(request.body ?? "").digest("hex");
  const payload = JSON.stringify(["scout-loopback/1", service, request.method, request.path, digest, ts, nonce]);
  return createHmac("sha256", Buffer.from(key, "hex")).update(payload).digest();
}

export function loopbackProofHeaders(key: string, service: LoopbackService, request: SignedRequest): Record<string, string> {
  const ts = String(Date.now()), nonce = randomBytes(16).toString("hex");
  return { [LOOPBACK_PROOF_HEADER]: `${ts}.${nonce}.${mac(key, service, request, ts, nonce).toString("hex")}` };
}

/** Created once per listener boot. The verifier never rereads its key from disk. */
export function createLoopbackAuthority(service: LoopbackService) {
  const key = randomBytes(32).toString("hex");
  const seen = new Map<string, number>();
  return {
    key,
    verify(header: unknown, request: SignedRequest): boolean {
      const match = typeof header === "string" && /^(\d{1,16})\.([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(header);
      if (!match) return false;
      const [, ts, nonce, signature] = match;
      const now = Date.now();
      if (Math.abs(now - Number(ts)) > SKEW_MS || seen.has(nonce)
        || !timingSafeEqual(mac(key, service, request, ts, nonce), Buffer.from(signature, "hex"))) return false;
      // Arrival-order expiry covers even a sender ahead by the full allowed skew.
      for (const [id, expiry] of seen) {
        if (expiry >= now) break;
        seen.delete(id);
      }
      if (seen.size >= 10_000) return false;
      seen.set(nonce, now + 2 * SKEW_MS);
      return true;
    },
  };
}
