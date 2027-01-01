import { parseScoutReplyContextFromEnv } from "../reply-context.ts";

// Optional evidence on an already authorized local publication. Never put a
// bearer in JSON, on a network transport, or in a tool's model-facing input.
// Read the active turn for every request, since MCP sessions outlive turns.
export function showProofHeaders(env: NodeJS.ProcessEnv, socketPath?: string | null): Record<string, string> {
  if (!socketPath?.trim()) return {};
  const proof = parseScoutReplyContextFromEnv(env)?.turn?.credential;
  return typeof proof === "string" && proof.length <= 4096 && /^st1\.[\w-]+\.[\w-]+$/.test(proof)
    ? { "x-openscout-show-proof": proof } : {};
}
