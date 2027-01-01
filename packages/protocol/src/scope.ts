/**
 * Composable statsD/Graphite-style Scope expression parser, validator, and matcher.
 *
 * Grammar:
 *   expr    := orExpr
 *   orExpr  := andExpr ('|' andExpr)*
 *   andExpr := notExpr ('&' notExpr)*
 *   notExpr := '!' notExpr | '(' expr ')' | pattern
 *   pattern := '*' | axis '.' segment ('.' segment)*   (segments may contain '*' or '**')
 */

import {
  DEFAULT_SCOPE_TAXONOMY,
  findClosestToken,
  matchSegments,
  type ScopeTaxonomy,
} from "./scope-taxonomy.js";

const MAX_SCOPE_EXPR_CHARS = 2048;
const MAX_SCOPE_AST_NODES = 128;

export type ScopeAst =
  | { kind: "all" }
  | { kind: "pattern"; raw: string; axis: string; segments: readonly string[]; matchSegments: readonly string[] }
  | { kind: "not"; operand: ScopeAst }
  | { kind: "and"; operands: readonly ScopeAst[] }
  | { kind: "or"; operands: readonly ScopeAst[] };

export type ScopeValidationError = {
  message: string;
  token?: string;
  suggestion?: string;
  position?: number;
};

export type ParseScopeResult =
  | {
      ok: true;
      ast: ScopeAst;
      normalized: string;
      referencedAxes: readonly string[];
    }
  | {
      ok: false;
      errors: readonly ScopeValidationError[];
    };

type Token = { type: "and" | "or" | "not" | "lparen" | "rparen" | "pattern"; pos: number; raw: string };

const operators = new Map<string, Token["type"]>([
  ["&", "and"], ["&&", "and"], ["|", "or"], ["||", "or"],
  ["!", "not"], ["(", "lparen"], [")", "rparen"],
]);

function tokenize(input: string): { tokens: Token[]; errors: ScopeValidationError[] } {
  const tokens: Token[] = [];
  const errors: ScopeValidationError[] = [];
  for (const match of input.matchAll(/&&?|\|\|?|[!()]|[^\s&|!()]+/g)) {
    const raw = match[0];
    const pos = match.index;
    const type = operators.get(raw) ?? "pattern";
    if (type === "pattern" && !/^[a-zA-Z0-9._*-]+$/.test(raw)) {
      errors.push({ message: `Unexpected characters in scope token "${raw}".`, token: raw, position: pos });
    } else {
      tokens.push({ type, pos, raw });
    }
  }
  return { tokens, errors };
}

function validatePatternToken(
  token: { raw: string; pos: number },
  taxonomy: ScopeTaxonomy,
): ScopeAst | ScopeValidationError {
  const location = { token: token.raw, position: token.pos };
  const lowered = token.raw.toLowerCase();
  if (lowered === "*" || lowered === "**") {
    return { kind: "all" };
  }

  const segments = lowered.split(".");
  if (segments.some((seg) => seg.length === 0)) {
    return {
      ...location,
      message: `Empty segment in scope pattern "${token.raw}".`,
    };
  }
  if (segments.length < 2) {
    const closestAxis = findClosestToken(lowered, taxonomy.axes.keys());
    return {
      ...location,
      message: `Scope pattern "${token.raw}" must specify "axis.value" or "*".`,
      suggestion: closestAxis ? `${closestAxis}.*` : undefined,
    };
  }

  const axisName = segments[0];
  if (axisName.includes("*")) {
    return {
      ...location,
      message: `Scope axis "${axisName}" cannot contain wildcards. Use "*" alone for global scope.`,
    };
  }

  const spec = taxonomy.axes.get(axisName);
  if (!spec) {
    const closestAxis = findClosestToken(axisName, taxonomy.axes.keys());
    const allowedAxes = Array.from(taxonomy.axes.keys()).sort().join(", ");
    return {
      ...location,
      message: `Unknown scope axis "${axisName}". Registered axes: ${allowedAxes}.`,
      suggestion: closestAxis ? `${closestAxis}.${segments.slice(1).join(".")}` : undefined,
    };
  }

  const valueSegments = segments.slice(1);
  if (spec.kind === "enum") {
    if (valueSegments.length !== 1) {
      return {
        ...location,
        message: `Enum axis "${axisName}" accepts a single segment (or "*"), got "${valueSegments.join(".")}".`,
      };
    }
    const val = valueSegments[0];
    if (!val.includes("*")) {
      const allowed = spec.values ?? [];
      if (!allowed.includes(val)) {
        const aliased = spec.aliases?.[val];
        const closest = aliased ?? findClosestToken(val, allowed);
        return {
          ...location,
          message: `Unknown value "${val}" for enum axis "${axisName}". Allowed: ${allowed.join(", ")}.`,
          suggestion: closest ? `${axisName}.${closest}` : undefined,
        };
      }
    }
  }

  // On non-path axes, bare "<axis>.*" matches any depth under <axis> (e.g. "repo.*" matches "repo.org.name").
  // Path axes preserve shallow "*" vs recursive "**" directory semantics.
  const compiledSegments =
    spec.kind !== "path" && valueSegments.length === 1 && valueSegments[0] === "*"
      ? [axisName, "**"]
      : segments;

  return { kind: "pattern", raw: lowered, axis: axisName, segments, matchSegments: compiledSegments };
}

function assertNever(node: never): never {
  throw new Error(`Unknown scope node: ${JSON.stringify(node)}`);
}

export function formatScopeAst(ast: ScopeAst): string {
  switch (ast.kind) {
    case "all":
      return "*";
    case "pattern":
      return ast.raw;
    case "not":
      return ast.operand.kind === "and" || ast.operand.kind === "or"
        ? `!(${formatScopeAst(ast.operand)})`
        : `!${formatScopeAst(ast.operand)}`;
    case "and":
      return ast.operands
        .map((op) => (op.kind === "or" ? `(${formatScopeAst(op)})` : formatScopeAst(op)))
        .join(" & ");
    case "or":
      return ast.operands.map((op) => formatScopeAst(op)).join(" | ");
    default: return assertNever(ast);
  }
}

export function parseScope(
  expr: string,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): ParseScopeResult {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { ok: false, errors: [{ message: "Scope expression cannot be empty." }] };
  }
  if (trimmed.length > MAX_SCOPE_EXPR_CHARS) {
    return {
      ok: false,
      errors: [{ message: `Scope expression exceeds maximum length (${MAX_SCOPE_EXPR_CHARS} characters).` }],
    };
  }

  const { tokens, errors } = tokenize(trimmed);
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  let cursor = 0;
  let nodeCount = 0;
  const parseErrors: ScopeValidationError[] = [];
  const axes = new Set<string>();

  const peek = () => tokens[cursor];
  const consume = () => tokens[cursor++];

  function parseChain(kind: "or" | "and"): ScopeAst | null {
    const next = kind === "or" ? () => parseChain("and") : parseNot;
    const first = next();
    if (!first) return null;
    const operands = [first];
    while (peek()?.type === kind) {
      consume();
      const operand = next();
      if (!operand) return null;
      operands.push(operand);
    }
    return operands.length === 1 ? first : { kind, operands };
  }

  function parseNot(): ScopeAst | null {
    if (peek()?.type === "not") {
      consume();
      const operand = parseNot();
      if (!operand) return null;
      return { kind: "not", operand };
    }
    return parsePrimary();
  }

  function parsePrimary(): ScopeAst | null {
    const tok = peek();
    if (!tok) {
      parseErrors.push({ message: "Unexpected end of scope expression." });
      return null;
    }
    if (tok.type === "lparen") {
      consume();
      const inner = parseChain("or");
      if (!inner) return null;
      if (peek()?.type !== "rparen") {
        parseErrors.push({ message: 'Expected closing ")".', position: tok.pos });
        return null;
      }
      consume();
      return inner;
    }
    if (tok.type === "pattern") {
      if (++nodeCount > MAX_SCOPE_AST_NODES) {
        parseErrors.push({ message: `Scope expression exceeds maximum complexity (${MAX_SCOPE_AST_NODES} nodes).` });
        return null;
      }
      consume();
      const validated = validatePatternToken(tok, taxonomy);
      if (!("kind" in validated)) {
        parseErrors.push(validated);
        return null;
      }
      if (validated.kind === "pattern") axes.add(validated.axis);
      return validated;
    }
    parseErrors.push({
      message: `Unexpected token "${tok.raw}" in scope expression.`,
      token: tok.raw,
      position: tok.pos,
    });
    return null;
  }

  const ast = parseChain("or");
  if (ast && cursor < tokens.length) {
    const extra = tokens[cursor];
    parseErrors.push({
      message: `Unexpected trailing token "${extra.raw}". Did you forget "&" or "|"?`,
      token: extra.raw,
      position: extra.pos,
    });
  }

  if (parseErrors.length > 0 || !ast) {
    return { ok: false, errors: parseErrors };
  }

  return {
    ok: true,
    ast,
    normalized: formatScopeAst(ast),
    referencedAxes: Array.from(axes).sort(),
  };
}

function matchAst(ast: ScopeAst, facetSegmentsList: readonly (readonly string[])[]): boolean {
  switch (ast.kind) {
    case "all":
      return true;
    case "pattern":
      return facetSegmentsList.some((segs) => matchSegments(ast.matchSegments, segs));
    case "not":
      return !matchAst(ast.operand, facetSegmentsList);
    case "and":
      return ast.operands.every((op) => matchAst(op, facetSegmentsList));
    case "or":
      return ast.operands.some((op) => matchAst(op, facetSegmentsList));
    default: return assertNever(ast);
  }
}

export function matchScope(
  exprOrAst: string | ScopeAst,
  facets: readonly string[],
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): boolean {
  let ast: ScopeAst;
  if (typeof exprOrAst === "string") {
    const parsed = parseScope(exprOrAst, taxonomy);
    if (!parsed.ok) {
      const first = parsed.errors[0];
      const hint = first.suggestion ? ` Did you mean "${first.suggestion}"?` : "";
      throw new Error(`Invalid scope expression "${exprOrAst}": ${first.message}${hint}`);
    }
    ast = parsed.ast;
  } else {
    ast = exprOrAst;
  }

  const facetSegmentsList = facets.map((f) => f.trim().toLowerCase().split("."));
  return matchAst(ast, facetSegmentsList);
}
