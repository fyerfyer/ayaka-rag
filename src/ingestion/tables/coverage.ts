import type { ParsedTableGridCell } from "./types.js";

export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseSpan(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

export function buildCoverage(
  cells: readonly ParsedTableGridCell[],
  nRows: number,
  nCols: number,
): Array<Array<ParsedTableGridCell | null>> {
  const coverage: Array<Array<ParsedTableGridCell | null>> = Array.from({ length: nRows }, () =>
    Array.from({ length: nCols }, () => null),
  );
  for (const cell of cells) {
    for (let r = cell.rowIndex; r < cell.rowIndex + cell.rowSpan; r += 1) {
      const coverageRow = coverage[r];
      if (!coverageRow) continue;
      for (let c = cell.colIndex; c < cell.colIndex + cell.colSpan; c += 1) {
        if (c < nCols) coverageRow[c] = cell;
      }
    }
  }
  return coverage;
}

export function uniqueCoveringCells(
  coverageRow: Array<ParsedTableGridCell | null>,
): ParsedTableGridCell[] {
  const seen = new Set<ParsedTableGridCell>();
  const result: ParsedTableGridCell[] = [];
  for (const cell of coverageRow) {
    if (cell === null || seen.has(cell) || cell.text.trim().length === 0) continue;
    seen.add(cell);
    result.push(cell);
  }
  return result;
}
