// NATS tail consumes one or more tokens. No regex compilation from user input.
export function validSubject(value: string, pattern = false): boolean {
  if (!value || value.length > 512) return false;
  const tokens = value.split(".");
  return tokens.length <= 16 && tokens.every((t, i) =>
    /^[a-zA-Z0-9_-]{1,128}$/.test(t) || (pattern && (t === "*" || (t === ">" && i === tokens.length - 1))));
}

export function subjectMatches(pattern: string, subject: string): boolean {
  if (!validSubject(pattern, true) || !validSubject(subject)) return false;
  const parts = subject.split(".");
  const tokens = pattern.split(".");
  for (let i = 0; i < tokens.length; i++) {
    if (!parts[i]) return false;
    if (tokens[i] === ">") return true;
    if (tokens[i] !== "*" && tokens[i] !== parts[i]) return false;
  }
  return parts.length === tokens.length;
}
