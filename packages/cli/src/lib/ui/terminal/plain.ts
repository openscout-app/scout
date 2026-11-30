/**
 * Text that another machine or a transcript supplied, made safe to print: no
 * escape sequence or other control character reaches the terminal. Line breaks stay.
 */
export function stripTerminalControls(text: string): string {
  return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]+/g, " ");
}
