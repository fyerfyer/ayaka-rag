import { buildCoverage } from "./coverage.js";
import type { ParsedTableGrid, ParsedTableGridCell, TableCellHeaderPaths } from "./types.js";

function appendUniquePath(
  path: string[],
  seen: Set<string>,
  covering: ParsedTableGridCell,
  cell: ParsedTableGridCell,
): void {
  if (covering === cell) return;
  const trimmed = covering.text.trim();
  if (!trimmed || seen.has(trimmed)) return;
  seen.add(trimmed);
  path.push(trimmed);
}

export function computeTableCellHeaderPaths(grid: ParsedTableGrid): TableCellHeaderPaths[] {
  const coverage = buildCoverage(grid.cells, grid.nRows, grid.nCols);

  return grid.cells.map((cell) => {
    const colHeaderPath: string[] = [];
    const seenCol = new Set<string>();
    for (let r = 0; r < grid.headerRows; r += 1) {
      const covering = coverage[r]?.[cell.colIndex] ?? null;
      if (covering === null) continue;
      appendUniquePath(colHeaderPath, seenCol, covering, cell);
    }
    const rowHeaderPath: string[] = [];
    const seenRow = new Set<string>();
    for (let c = 0; c < grid.headerCols; c += 1) {
      const covering = coverage[cell.rowIndex]?.[c] ?? null;
      if (covering === null) continue;
      appendUniquePath(rowHeaderPath, seenRow, covering, cell);
    }
    return {
      rowIndex: cell.rowIndex,
      colIndex: cell.colIndex,
      isHeader: cell.isHeader || cell.rowIndex < grid.headerRows || cell.colIndex < grid.headerCols,
      rowHeaderPath,
      colHeaderPath,
    };
  });
}
