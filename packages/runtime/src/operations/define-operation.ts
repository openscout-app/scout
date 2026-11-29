import * as z from "zod/v4";

/**
 * CLI projection hints for one input field of a defined operation.
 *
 * The CLI adapter derives `--kebab-case` flags, types, defaults, and `--help`
 * descriptions directly from the Zod schema; these hints only add ergonomics
 * that JSON/MCP schemas do not express (positionals, short aliases, repeatable
 * flags, or inline JSON values).
 */
export interface OperationCliOption {
  /** Short or alternate flag alias, e.g. "-t" or "--room". */
  readonly alias?: string;
  /** Additional flag aliases, e.g. `["-p", "--participant"]`. */
  readonly aliases?: readonly string[];
  /** Optional 0-based positional argument index. */
  readonly positional?: number;
  /** Collect repeated occurrences of this flag into a string array. */
  readonly repeatable?: boolean;
  /** Parse the raw CLI flag value as JSON before Zod validation. */
  readonly json?: boolean;
  /** Placeholder name shown in generated `--help` output, e.g. "<title>". */
  readonly valueHint?: string;
}

export interface OperationCliSpec {
  /** Command path under `scout`, e.g. `["room", "convene"]`. */
  readonly command: readonly [string, ...string[]];
  readonly examples?: readonly string[];
  readonly options?: Readonly<Record<string, OperationCliOption>>;
}

export interface OperationAnnotations {
  readonly readOnly: boolean;
  readonly idempotent: boolean;
  readonly destructive: boolean;
  readonly openWorld: boolean;
}

export interface DefineOperationSpec<
  TInput extends z.ZodObject<any>,
  TOutput extends z.ZodTypeAny,
> {
  /** Stable dot-separated identifier, e.g. `"rooms.convene"`. */
  readonly name: string;
  /** Optional MCP tool name override (defaults to `name.replaceAll(".", "_")`). */
  readonly mcpName?: string;
  /** Broker HTTP method. */
  readonly method: "GET" | "POST";
  /** Broker HTTP path, e.g. `"/v1/rooms/convene"`. */
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly description: string;
  readonly input: TInput;
  readonly output: TOutput;
  readonly annotations?: Partial<OperationAnnotations>;
  /** When true, remote mesh callers are refused on the HTTP transport. */
  readonly localOnly?: boolean;
  readonly cli?: OperationCliSpec;
}

export interface OperationDefinition<
  TInput extends z.ZodObject<any> = z.ZodObject<any>,
  TOutput extends z.ZodTypeAny = z.ZodTypeAny,
> {
  readonly name: string;
  readonly mcpName: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly title: string;
  readonly summary: string;
  readonly description: string;
  readonly input: TInput;
  readonly output: TOutput;
  readonly annotations: OperationAnnotations;
  readonly localOnly: boolean;
  readonly cli?: OperationCliSpec;
}

export type OperationInput<T extends OperationDefinition<any, any>> = z.infer<T["input"]>;
export type OperationOutput<T extends OperationDefinition<any, any>> = z.infer<T["output"]>;

/**
 * Structured error thrown by operation handlers.
 *
 * Maps directly to an HTTP status + JSON body on the broker router, an error
 * payload in MCP, and a formatted message in the CLI without leaking internal
 * stack traces or credentials.
 */
export class OperationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fix?: string,
  ) {
    super(message);
    this.name = "OperationError";
  }
}

/**
 * Define one Scout operation once and project it to the broker HTTP API,
 * MCP tool server, and CLI from the same Zod input/output contract.
 */
export function defineOperation<
  TInput extends z.ZodObject<any>,
  TOutput extends z.ZodTypeAny,
>(spec: DefineOperationSpec<TInput, TOutput>): OperationDefinition<TInput, TOutput> {
  const name = spec.name.trim();
  if (!/^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/.test(name)) {
    throw new Error(`Invalid operation name "${spec.name}": expected dot-separated lowercase segments (e.g. "rooms.convene").`);
  }
  const mcpName = (spec.mcpName ?? name.replace(/[.-]/g, "_")).trim();
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(mcpName)) {
    throw new Error(`Invalid MCP tool name "${mcpName}" for operation "${name}".`);
  }
  const path = spec.path.trim();
  if (!path.startsWith("/v1/")) {
    throw new Error(`Invalid operation path "${spec.path}" for "${name}": expected a "/v1/..." path.`);
  }
  const readOnly = spec.annotations?.readOnly ?? (spec.method === "GET");
  return Object.freeze({
    name,
    mcpName,
    method: spec.method,
    path,
    title: spec.title.trim(),
    summary: spec.summary.trim(),
    description: spec.description.trim(),
    input: spec.input,
    output: spec.output,
    annotations: Object.freeze({
      readOnly,
      idempotent: spec.annotations?.idempotent ?? readOnly,
      destructive: spec.annotations?.destructive ?? false,
      openWorld: spec.annotations?.openWorld ?? false,
    }),
    localOnly: spec.localOnly ?? false,
    ...(spec.cli ? { cli: spec.cli } : {}),
  });
}

/** Convert a camelCase field name into a CLI flag name (`joinTimeoutSeconds` -> `join-timeout-seconds`). */
export function fieldNameToFlag(field: string): string {
  return field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** Unwrap optional/default/nullable wrappers to inspect the underlying Zod schema. */
export function unwrapZodSchema(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
  defaultValue?: unknown;
  description?: string;
} {
  let current: any = schema;
  let optional = false;
  let defaultValue: unknown = undefined;
  let description: string | undefined = typeof current?.description === "string" ? current.description : undefined;

  for (let depth = 0; depth < 8 && current; depth++) {
    if (!description && typeof current.description === "string") {
      description = current.description;
    }
    const type = current.def?.type ?? current._def?.type;
    if (type === "optional" || type === "nullable") {
      optional = true;
      current = current.def?.innerType ?? current._def?.innerType;
      continue;
    }
    if (type === "default") {
      optional = true;
      const rawDefault = current.def?.defaultValue ?? current._def?.defaultValue;
      defaultValue = typeof rawDefault === "function" ? rawDefault() : rawDefault;
      current = current.def?.innerType ?? current._def?.innerType;
      continue;
    }
    break;
  }

  return { inner: current ?? schema, optional, defaultValue, description };
}
