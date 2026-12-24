export function printable(value: string): string {
  return value.replace(/\t/g, " ").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "\uFFFD");
}
