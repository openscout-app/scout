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

type Token =
  | { type: "and" | "or" | "not" | "lparen" | "rparen"; pos: number; raw: string }
  | { type: "pattern"; pos: number; raw: string };

function tokenize(input: string): { tokens: Token[]; errors: ScopeValidationError[] } {
  const tokens: Token[] = [];
  const errors: ScopeValidationError[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "&") {
      // Allow both & and &&
      const len = input[i + 1] === "&" ? 2 : 1;
      tokens.push({ type: "and", pos: i, raw: input.slice(i, i + len) });
      i += len;
      continue;
    }
    if (ch === "|") {
      const len = input[i + 1] === "|" ? 2 : 1;
      tokens.push({ type: "or", pos: i, raw: input.slice(i, i + len) });
      i += len;
      continue;
    }
    if (ch === "!") {
      tokens.push({ type: "not", pos: i, raw: "!" });
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen", pos: i, raw: "(" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen", pos: i, raw: ")" });
      i += 1;
      continue;
    }

    const start = i;
    while (i < input.length && !/[\s&|!()]/.test(input[i]!)) {
      i += 1;
    }
    const raw = input.slice(start, i);
    if (!/^[a-zA-Z0-9._*-]+$/.test(raw)) {
      errors.push({
        message: `Unexpected characters in scope token "${raw}".`,
        token: raw,
        position: start,
      });
    } else {
      tokens.push({ type: "pattern", pos: start, raw });
    }
  }

  return { tokens, errors };
}

function validatePatternToken(
  token: { raw: string; pos: number },
  taxonomy: ScopeTaxonomy,
): { node?: ScopeAst; error?: ScopeValidationError; axis?: string } {
  const lowered = token.raw.toLowerCase();
  if (lowered === "*" || lowered === "**") {
    return { node: { kind: "all" } };
  }

  const segments = lowered.split(".");
  if (segments.some((seg) => seg.length === 0)) {
    return {
      error: {
        message: `Empty segment in scope pattern "${token.raw}".`,
        token: token.raw,
        position: token.pos,
      },
    };
  }
  if (segments.length < 2) {
    const closestAxis = findClosestToken(lowered, taxonomy.axes.keys());
    return {
      error: {
        message: `Scope pattern "${token.raw}" must specify "axis.value" or "*".`,
        token: token.raw,
        position: token.pos,
        suggestion: closestAxis ? `${closestAxis}.*` : undefined,
      },
    };
  }

  const axisName = segments[0]!;
  if (axisName.includes("*")) {
    return {
      error: {
        message: `Scope axis "${axisName}" cannot contain wildcards. Use "*" alone for global scope.`,
        token: token.raw,
        position: token.pos,
      },
    };
  }

  const spec = taxonomy.axes.get(axisName);
  if (!spec) {
    const closestAxis = findClosestToken(axisName, taxonomy.axes.keys());
    const allowedAxes = Array.from(taxonomy.axes.keys()).sort().join(", ");
    return {
      error: {
        message: `Unknown scope axis "${axisName}". Registered axes: ${allowedAxes}.`,
        token: token.raw,
        position: token.pos,
        suggestion: closestAxis ? `${closestAxis}.${segments.slice(1).join(".")}` : undefined,
      },
    };
  }

  const valueSegments = segments.slice(1);
  if (spec.kind === "enum") {
    if (valueSegments.length !== 1) {
      return {
        error: {
          message: `Enum axis "${axisName}" accepts a single segment (or "*"), got "${valueSegments.join(".")}".`,
          token: token.raw,
          position: token.pos,
        },
      };
    }
    const val = valueSegments[0]!;
    if (!val.includes("*")) {
      const allowed = spec.values ?? [];
      if (!allowed.includes(val)) {
        const aliased = spec.aliases?.[val];
        const closest = aliased ?? findClosestToken(val, allowed);
        return {
          error: {
            message: `Unknown value "${val}" for enum axis "${axisName}". Allowed: ${allowed.join(", ")}.`,
            token: token.raw,
            position: token.pos,
            suggestion: closest ? `${axisName}.${closest}` : undefined,
          },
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

  return {
    node: { kind: "pattern", raw: lowered, axis: axisName, segments, matchSegments: compiledSegments },
    axis: axisName,
  };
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

  const bumpNode = (): boolean => {
    nodeCount += 1;
    if (nodeCount > MAX_SCOPE_AST_NODES) {
      parseErrors.push({ message: `Scope expression exceeds maximum complexity (${MAX_SCOPE_AST_NODES} nodes).` });
      return false;
    }
    return true;
  };

  const peek = () => tokens[cursor];
  const consume = () => tokens[cursor++];

  function parseOr(): ScopeAst | null {
    const left = parseAnd();
    if (!left) return null;
    const items: ScopeAst[] = [left];
    while (peek()?.type === "or") {
      consume();
      const right = parseAnd();
      if (!right) return null;
      items.push(right);
    }
    return items.length === 1 ? items[0]! : { kind: "or", operands: items };
  }

  function parseAnd(): ScopeAst | null {
    const left = parseNot();
    if (!left) return null;
    const items: ScopeAst[] = [left];
    while (peek()?.type === "and") {
      consume();
      const right = parseNot();
      if (!right) return null;
      items.push(right);
    }
    return items.length === 1 ? items[0]! : { kind: "and", operands: items };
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
      const inner = parseOr();
      if (!inner) return null;
      if (peek()?.type !== "rparen") {
        parseErrors.push({ message: 'Expected closing ")".', position: tok.pos });
        return null;
      }
      consume();
      return inner;
    }
    if (tok.type === "pattern") {
      if (!bumpNode()) return null;
      consume();
      const validated = validatePatternToken(tok, taxonomy);
      if (validated.error) {
        parseErrors.push(validated.error);
        return null;
      }
      if (validated.axis) axes.add(validated.axis);
      return validated.node!;
    }
    parseErrors.push({
      message: `Unexpected token "${tok.raw}" in scope expression.`,
      token: tok.raw,
      position: tok.pos,
    });
    return null;
  }

  const ast = parseOr();
  if (ast && cursor < tokens.length) {
    const extra = tokens[cursor]!;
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
      const first = parsed.errors[0]!;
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
