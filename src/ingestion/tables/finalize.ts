import { buildCoverage } from "./coverage.js";
import { applyHeaderInference } from "./header-inference.js";
import type { ParsedTableGrid, ParsedTableGridCell } from "./types.js";

export function finalizeGrid(cells: ParsedTableGridCell[]): ParsedTableGrid | null {
  if (cells.length === 0) return null;

  let nRows = 0;
  let nCols = 0;
  for (const cell of cells) {
    nRows = Math.max(nRows, cell.rowIndex + cell.rowSpan);
    nCols = Math.max(nCols, cell.colIndex + cell.colSpan);
  }
  if (nRows <= 0 || nCols <= 0) return null;

  const rows: ParsedTableGridCell[][] = Array.from({ length: nRows }, () => []);
  for (const cell of cells) {
    rows[cell.rowIndex]?.push(cell);
  }
  for (const row of rows) {
    row.sort((a, b) => a.colIndex - b.colIndex);
  }

  const sortedCells = [...cells].sort((a, b) => a.rowIndex - b.rowIndex || a.colIndex - b.colIndex);
  const coverage = buildCoverage(sortedCells, nRows, nCols);
  const headerAt: boolean[][] = Array.from({ length: nRows }, () =>
    Array.from({ length: nCols }, () => false),
  );
  for (const cell of sortedCells) {
    for (let r = cell.rowIndex; r < cell.rowIndex + cell.rowSpan; r += 1) {
      const headerRow = headerAt[r];
      if (!headerRow) continue;
      for (let c = cell.colIndex; c < cell.colIndex + cell.colSpan; c += 1) {
        if (c < nCols) headerRow[c] = cell.explicitHeader;
      }
    }
  }

  let headerRows = 0;
  for (let r = 0; r < nRows; r += 1) {
    const headerRow = headerAt[r];
    if (!headerRow?.every(Boolean)) break;
    headerRows += 1;
  }

  let headerCols = 0;
  for (let c = 0; c < nCols; c += 1) {
    let allHeader = true;
    for (let r = 0; r < nRows; r += 1) {
      if (headerAt[r]?.[c] !== true) {
        allHeader = false;
        break;
      }
    }
    if (!allHeader) break;
    headerCols += 1;
  }

  const hadExplicitHeaderCell = sortedCells.some((cell) => cell.explicitHeader);
  const hasMeaningfulExplicitHeader = sortedCells.some(
    (cell) => cell.explicitHeader && cell.text.trim().length > 0,
  );

  ({ headerRows, headerCols } = applyHeaderInference({
    coverage,
    nRows,
    nCols,
    headerRows,
    headerCols,
    hadExplicitHeaderCell,
    hasMeaningfulExplicitHeader,
  }));

  for (const cell of sortedCells) {
    cell.isHeader =
      (cell.explicitHeader && cell.text.trim().length > 0) ||
      cell.rowIndex < headerRows ||
      cell.colIndex < headerCols;
  }

  return {
    rows,
    cells: sortedCells,
    nRows,
    nCols,
    headerRows,
    headerCols,
  };
}
