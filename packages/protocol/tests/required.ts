/** Fail at fixture setup rather than passing a missing value to the subject. */
export function required<T>(value: T): NonNullable<T> {
  if (value == null) throw new Error("Expected a fixture value");
  return value;
}
