/**
 * The decisions the Scout Control Plane view makes without a DOM: which
 * surface it is on, and how a raw Scout string reads as one line.
 */

/** Below this height the page is a card in a chat, whatever the host calls it. */
export const PANE_MIN_HEIGHT = 520;
/** From this width a selected row opens beside the list instead of under it. */
export const WIDE_MIN_WIDTH = 860;

export type Surface = "inline" | "pane" | "wide";

/**
 * A host that says `fullscreen` gave the page a pane. Some hosts open a side
 * pane without saying so; there the viewport is tall and does not follow the
 * content. A host that caps the height, or sizes the frame to the content, is
 * showing a chat card.
 */
export function surfaceOf(view: {
  displayMode?: string;
  maxHeight?: number;
  width: number;
  height: number;
  /** Height of the page as a chat card, once it was drawn as one. */
  cardHeight?: number;
}): Surface {
  const pane = view.displayMode === "fullscreen"
    || (!view.maxHeight && view.height >= PANE_MIN_HEIGHT && Math.abs(view.height - (view.cardHeight ?? 0)) > 8);
  if (!pane) return "inline";
  return view.width >= WIDE_MIN_WIDTH ? "wide" : "pane";
}

/** The text without its Markdown marks, links as their text. Lines stay. */
export function unmarked(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)?/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*|`+/g, "")
    .trim();
}

/** One readable line, or null when there is nothing to read. */
export function plainText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = unmarked(value).replace(/\s+/g, " ");
  return text && text !== "[redacted]" ? text : null;
}

/** The first of these that says something; a generated session id does not. */
export function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    const text = plainText(value);
    if (text && !/^session-\w+-\w+/.test(text)) return text;
  }
  return null;
}

/** An agent id without its generated session prefix: `session-a1-b2.fixer.mini` reads `fixer.mini`. */
export function agentLabel(id: unknown): string | null {
  return plainText(id)?.replace(/^session-\w+-\w+\.?/, "") || null;
}
