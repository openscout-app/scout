import { classifiedPrompt, type PromptPart } from "../../protocol/prompt-parts.js";

/** The integration appends a reminder containing the agent context after
 * the request. Generic reminders, examples and unclosed text stay literal. */
export function classifyOpenCodePrompt(text: string) {
  const block = "<system-reminder>";
  const close = "</system-reminder>";
  const raw = text.trim();
  if (!raw.endsWith(close)) return null;
  const start = raw.lastIndexOf(block);
  if (start < 0 || (start > 0 && raw[start - 1] !== "\n")) return null;
  const reminder = raw.slice(start + block.length, -close.length);
  if (!reminder.includes("<agent-context>") || !reminder.includes("</agent-context>")) return null;
  let words = raw.slice(0, start).trim();
  // A greeting request has a separate host-written preamble.
  if (words.startsWith(block) && words.endsWith(close) && words.includes("<greeting-message />")
    && words.indexOf(close) === words.length - close.length) words = "";
  const parts: PromptPart[] = [];
  const attachments = "</mavis-attachments>";
  if (words.startsWith("<mavis-attachments>") && words.includes(attachments)) {
    parts.push({ kind: "context", name: "mavis-attachments", label: "Attachments" });
    words = words.slice(words.indexOf(attachments) + attachments.length).trimStart();
  }
  if (words) parts.push({ kind: "words", text: words });
  parts.push({ kind: "context", name: "agent-context", label: "Agent context" });
  return classifiedPrompt(parts);
}
