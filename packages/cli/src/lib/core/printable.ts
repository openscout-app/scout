export function printable(value: string): string {
  return value.replace(/\t/g, " ").replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "\uFFFD");
}
