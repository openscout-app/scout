import { classifiedPrompt } from "../../protocol/prompt-parts.js";

// Grok sends task completion through the user channel. Require the whole
// reminder, including the same call ID in the output retrieval instruction.
const COMPLETION = /^<system-reminder>\r?\nBackground task "(call[-_][\w-]+)" completed \(exit code: (-?\d+)\)\.?\r?\nDescription: [^\r\n]+\r?\nUse \w+\("\1"\) to see the [^\r\n]*output\.?\r?\n<\/system-reminder>$/u;

export function classifyGrokPrompt(text: string) {
  const match = COMPLETION.exec(text.trim());
  if (!match) return null;
  return classifiedPrompt([{
    kind: "notice",
    source: "task",
    status: "completed",
    summary: `Background task completed (exit code ${match[2]})`,
  }]);
}
