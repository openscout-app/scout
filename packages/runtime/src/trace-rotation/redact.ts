export type RedactionResult = {
  text: string;
  redactionsCount: number;
};

type SecretPattern = {
  label: string;
  regex: RegExp;
};

const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    label: "private-key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    label: "github-token",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  },
  {
    label: "github-pat",
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    label: "openai-key",
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    label: "anthropic-key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    label: "aws-access-key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    label: "google-api-key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    label: "slack-token",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  },
  {
    label: "bearer-token",
    regex: /(Authorization["']?\s*[:=]\s*["']?Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  },
];

/**
 * Scrub common credential patterns before writing trace digests or uploading
 * compressed cold trace archives to a shared backend or Git forge.
 */
export function redactSecrets(input: string): RedactionResult {
  let text = input;
  let redactionsCount = 0;

  for (const { label, regex } of SECRET_PATTERNS) {
    regex.lastIndex = 0;
    if (label === "bearer-token") {
      text = text.replace(regex, (_match, prefix: string) => {
        redactionsCount += 1;
        return `${prefix}[REDACTED:${label}]`;
      });
    } else {
      text = text.replace(regex, () => {
        redactionsCount += 1;
        return `[REDACTED:${label}]`;
      });
    }
  }

  return { text, redactionsCount };
}
