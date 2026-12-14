// Where a window goes, as parts of a display. Everything here is arithmetic on
// fractions: nothing is asked and nothing moves.

/** The places a window can go, and the parts of a display a group can share. */
export const WINDOW_SLOTS = Object.freeze([
  "left", "right", "top", "bottom", "maximize", "center",
  "top-left", "top-right", "bottom-left", "bottom-right",
  "left-third", "center-third", "right-third",
] as const);
/** Windows in one arrangement: the agent's own cap. */
export const ARRANGE_WINDOWS_MAX = 16;

export type Part = { x: number; y: number; w: number; h: number };
export type Grid = { columns: number; rows: number };

export class LayoutError extends Error {}

const GRID_MAX = 12;
const THIRD = 1 / 3;
const SLOT_PARTS: Readonly<Record<(typeof WINDOW_SLOTS)[number], readonly [number, number, number, number]>> = {
  left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], top: [0, 0, 1, 0.5], bottom: [0, 0.5, 1, 0.5],
  maximize: [0, 0, 1, 1], center: [0.1, 0.1, 0.8, 0.8],
  "top-left": [0, 0, 0.5, 0.5], "top-right": [0.5, 0, 0.5, 0.5], "bottom-left": [0, 0.5, 0.5, 0.5], "bottom-right": [0.5, 0.5, 0.5, 0.5],
  "left-third": [0, 0, THIRD, 1], "center-third": [THIRD, 0, THIRD, 1], "right-third": [2 * THIRD, 0, THIRD, 1],
};

/** A part of a display that can be cut further. */
export class Area implements Part {
  constructor(readonly x = 0, readonly y = 0, readonly w = 1, readonly h = 1) {}

  /** A part of this area, in fractions of it. */
  part(x: number, y: number, w: number, h: number): Area {
    return new Area(this.x + this.w * x, this.y + this.h * y, this.w * w, this.h * h);
  }
  left(share = 0.5): Area { return this.part(0, 0, share, 1); }
  right(share = 0.5): Area { return this.part(1 - share, 0, share, 1); }
  top(share = 0.5): Area { return this.part(0, 0, 1, share); }
  bottom(share = 0.5): Area { return this.part(0, 1 - share, 1, share); }
  /** Equal columns, left to right. */
  columns(count: number): Area[] { return this.grid(count, 1).cells; }
  /** Equal rows, top to bottom. */
  rows(count: number): Area[] { return this.grid(1, count).cells; }
  grid(columns: number, rows: number): AreaGrid { return new AreaGrid(this, columns, rows); }
}

/** Cells count from 1, left to right and then down. */
export class AreaGrid {
  readonly cells: Area[];
  constructor(readonly area: Area, readonly columns: number, readonly rows: number) {
    if (![columns, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= GRID_MAX)) {
      throw new LayoutError(`A grid is columns by rows, each 1 to ${GRID_MAX}, such as 3x2.`);
    }
    this.cells = Array.from({ length: columns * rows }, (_, at) =>
      area.part((at % columns) / columns, Math.floor(at / columns) / rows, 1 / columns, 1 / rows));
  }
  cell(number: number): Area {
    const found = this.cells[number - 1];
    if (!found) throw new LayoutError(`A ${this.columns}x${this.rows} grid has cells 1 to ${this.cells.length}.`);
    return found;
  }
  /** Row and slot, both from 1. */
  at(row: number, slot: number): Area { return this.cell(this.number(row, slot)); }
  row(row: number): { slot(slot: number): Area; all: Area } {
    const first = this.number(row, 1);
    return { slot: (slot) => this.at(row, slot), all: this.span(first, first + this.columns - 1) };
  }
  column(column: number): { slot(slot: number): Area; all: Area } {
    const first = this.number(1, column);
    return { slot: (slot) => this.at(slot, column), all: this.span(first, first + this.columns * (this.rows - 1)) };
  }
  /** The block between two cells, both included. */
  span(from: number, to: number): Area {
    const [a, b] = [this.cell(from), this.cell(to)];
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return new Area(x, y, Math.max(a.x + a.w, b.x + b.w) - x, Math.max(a.y + a.h, b.y + b.h) - y);
  }
  number(row: number, slot: number): number {
    if (!Number.isInteger(row) || !Number.isInteger(slot) || row < 1 || row > this.rows || slot < 1 || slot > this.columns) {
      throw new LayoutError(`A ${this.columns}x${this.rows} grid has rows 1 to ${this.rows} and slots 1 to ${this.columns}.`);
    }
    return (row - 1) * this.columns + slot;
  }
}

export function parseGrid(raw: string): Grid | undefined {
  const match = /^(\d{1,2})x(\d{1,2})$/i.exec(raw.trim());
  return match ? { columns: Number(match[1]), rows: Number(match[2]) } : undefined;
}

/**
 * A slot name (`top-left`), or cells of a grid: `3`, `1-5`, `r1c3`, `r1c1-r2c2`.
 * The grid is the one given, or the slot's own: `3x2:1-5`.
 */
export function parseSlot(raw: string, grid?: Grid): Area {
  const value = raw.trim().toLowerCase();
  const named = SLOT_PARTS[value as keyof typeof SLOT_PARTS];
  if (named && Object.hasOwn(SLOT_PARTS, value)) return new Area(...named);
  const [head, tail] = value.includes(":") ? value.split(/:(.*)/s) as [string, string] : [undefined, value];
  const own = head === undefined ? grid : parseGrid(head);
  const bad = () => new LayoutError(`"${raw}" is not a slot. Use ${WINDOW_SLOTS.join(", ")}, or cells of a grid: 3x2:1, 3x2:1-5, 3x2:r1c3.`);
  if (!own) throw bad();
  const cells = new AreaGrid(new Area(), own.columns, own.rows);
  const numbers = tail.split("-").map((cell) => {
    const at = /^r(\d{1,2})[cs](\d{1,2})$/.exec(cell);
    if (at) return cells.number(Number(at[1]), Number(at[2]));
    if (!/^\d{1,3}$/.test(cell)) throw bad();
    return Number(cell);
  });
  if (numbers.length === 1) return cells.cell(numbers[0]!);
  if (numbers.length === 2) return cells.span(numbers[0]!, numbers[1]!);
  throw bad();
}

export function isSlot(raw: string): boolean {
  try { parseSlot(raw); return true; } catch { return false; }
}

const overlaps = (a: Part, b: Part) =>
  a.x < b.x + b.w - 0.001 && b.x < a.x + a.w - 0.001 && a.y < b.y + b.h - 0.001 && b.y < a.y + a.h - 0.001;

/**
 * A part for each entry that has none. In a grid they take the free cells in
 * order. Without one, the first takes the larger half and the rest share the
 * other, beside it on a wide display and below it on a tall one.
 */
export function fillParts(given: ReadonlyArray<Part | undefined>, grid?: Grid, tall = false): Part[] {
  const open = given.filter((part) => !part).length;
  if (!open) return given as Part[];
  let free: Part[];
  if (grid) {
    free = new AreaGrid(new Area(), grid.columns, grid.rows).cells.filter((cell) => !given.some((part) => part && overlaps(part, cell)));
    if (free.length < open) throw new LayoutError(`The ${grid.columns}x${grid.rows} grid has ${free.length} free ${free.length === 1 ? "cell" : "cells"} for ${open} windows.`);
  } else {
    if (open !== given.length) throw new LayoutError("Give every window a slot, or name a grid so the others can fill its free cells.");
    const all = new Area();
    const rest = open - 1;
    free = !rest ? [all] : tall ? [all.top(), ...all.bottom().columns(rest)] : [all.left(), ...all.right().rows(rest)];
  }
  return given.map((part) => part ?? free.shift()!);
}
