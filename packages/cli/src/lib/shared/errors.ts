export class ScoutCliError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ScoutCliError";
  }
}

/** Fail where a required value is missing, not on a later property access. */
export function required<T>(value: T, label: string): NonNullable<T> {
  if (value == null) throw new Error(`Missing ${label}`);
  return value;
}
