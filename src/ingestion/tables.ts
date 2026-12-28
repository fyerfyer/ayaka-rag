import * as cheerio from "cheerio";
import { marked } from "marked";

interface ParsedTableGridCell {
  rowIndex: number;
  colIndex: number;
  rowSpan: number;
  colSpan: number;
  text: string;
  isHeader: boolean;
}

export interface ParsedTableGrid {
  rows: ParsedTableGridCell[][];
  cells: ParsedTableGridCell[];
  nRows: number;
  nCols: number;
  headerRows: number;
  headerCols: number;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function parseSpan(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finalizeGrid(cells: ParsedTableGridCell[]): ParsedTableGrid | null {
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

  const headerAt: boolean[][] = Array.from({ length: nRows }, () =>
    Array.from({ length: nCols }, () => false),
  );
  for (const cell of sortedCells) {
    for (let r = cell.rowIndex; r < cell.rowIndex + cell.rowSpan; r += 1) {
      const headerRow = headerAt[r];
      if (!headerRow) continue;
      for (let c = cell.colIndex; c < cell.colIndex + cell.colSpan; c += 1) {
        if (c < nCols) headerRow[c] = cell.isHeader;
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

  return {
    rows,
    cells: sortedCells,
    nRows,
    nCols,
    headerRows,
    headerCols,
  };
}

export function parseHtmlTable(html: string): ParsedTableGrid | null {
  const $ = cheerio.load(html);
  const cells: ParsedTableGridCell[] = [];
  const occupied = new Set<string>();
  let rowIndex = 0;

  for (const tr of $("tr").toArray()) {
    const cellElements = $(tr).children("th, td").toArray();
    if (cellElements.length === 0) continue;

    let colCursor = 0;

    for (const cellElement of cellElements) {
      while (occupied.has(`${rowIndex}:${colCursor}`)) colCursor += 1;

      const $cell = $(cellElement);
      const isHeader = $cell.is("th");
      const rowSpan = parseSpan($cell.attr("rowspan"));
      const colSpan = parseSpan($cell.attr("colspan"));
      const text = collapseWhitespace($cell.text());

      const cell: ParsedTableGridCell = {
        rowIndex,
        colIndex: colCursor,
        rowSpan,
        colSpan,
        text,
        isHeader,
      };
      cells.push(cell);

      for (let r = rowIndex; r < rowIndex + rowSpan; r += 1) {
        for (let c = colCursor; c < colCursor + colSpan; c += 1) {
          occupied.add(`${r}:${c}`);
        }
      }
      colCursor += colSpan;
    }

    rowIndex += 1;
  }

  return finalizeGrid(cells);
}

interface MarkdownTableTokenLike {
  type: "table";
  header: unknown[];
  rows: unknown[][];
}

function isMarkdownTableToken(value: unknown): value is MarkdownTableTokenLike {
  return (
    isRecord(value) &&
    value.type === "table" &&
    Array.isArray(value.header) &&
    Array.isArray(value.rows)
  );
}

function findTableToken(tokens: unknown[]): MarkdownTableTokenLike | null {
  for (const token of tokens) {
    if (isMarkdownTableToken(token)) return token;
  }
  for (const token of tokens) {
    if (!isRecord(token)) continue;
    const nested = token.tokens;
    if (Array.isArray(nested)) {
      const found = findTableToken(nested);
      if (found) return found;
    }
  }
  return null;
}

function markdownCellText(cell: unknown): string {
  if (typeof cell === "string") return collapseWhitespace(cell);
  if (typeof cell === "number") return String(cell);
  if (isRecord(cell)) {
    if (typeof cell.text === "string") return collapseWhitespace(cell.text);
    if (Array.isArray(cell.tokens)) {
      const parts: string[] = [];
      for (const token of cell.tokens) {
        if (isRecord(token) && typeof token.text === "string") parts.push(token.text);
        else if (isRecord(token) && typeof token.raw === "string") parts.push(token.raw);
      }
      if (parts.length > 0) return collapseWhitespace(parts.join(""));
    }
    if (typeof cell.raw === "string") return collapseWhitespace(cell.raw);
  }
  return "";
}

export interface TableCellHeaderPaths {
  rowIndex: number;
  colIndex: number;
  isHeader: boolean;
  rowHeaderPath: string[];
  colHeaderPath: string[];
}

function appendUniquePath(path: string[], seen: Set<string>, value: string, ownText: string): void {
  const trimmed = value.trim();
  if (!trimmed || trimmed === ownText || seen.has(trimmed)) return;
  seen.add(trimmed);
  path.push(trimmed);
}

export function computeTableCellHeaderPaths(grid: ParsedTableGrid): TableCellHeaderPaths[] {
  const coverage: Array<Array<ParsedTableGridCell | null>> = Array.from(
    { length: grid.nRows },
    () => Array.from({ length: grid.nCols }, () => null),
  );
  for (const cell of grid.cells) {
    for (let r = cell.rowIndex; r < cell.rowIndex + cell.rowSpan; r += 1) {
      const coverageRow = coverage[r];
      if (!coverageRow) continue;
      for (let c = cell.colIndex; c < cell.colIndex + cell.colSpan; c += 1) {
        if (c < grid.nCols) coverageRow[c] = cell;
      }
    }
  }

  return grid.cells.map((cell) => {
    const ownText = cell.text.trim();
    const colHeaderPath: string[] = [];
    const seenCol = new Set<string>();
    for (let r = 0; r < grid.headerRows; r += 1) {
      const covering = coverage[r]?.[cell.colIndex] ?? null;
      if (covering === null) continue;
      appendUniquePath(colHeaderPath, seenCol, covering.text, ownText);
    }
    const rowHeaderPath: string[] = [];
    const seenRow = new Set<string>();
    for (let c = 0; c < grid.headerCols; c += 1) {
      const covering = coverage[cell.rowIndex]?.[c] ?? null;
      if (covering === null) continue;
      appendUniquePath(rowHeaderPath, seenRow, covering.text, ownText);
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

export function parseMarkdownTable(markdown: string): ParsedTableGrid | null {
  const tokens: unknown[] = marked.lexer(markdown);
  const table = findTableToken(tokens);
  if (!table) return null;

  const cells: ParsedTableGridCell[] = [];
  let rowIndex = 0;

  const pushRow = (rawCells: unknown[], isHeader: boolean) => {
    for (let colIndex = 0; colIndex < rawCells.length; colIndex += 1) {
      cells.push({
        rowIndex,
        colIndex,
        rowSpan: 1,
        colSpan: 1,
        text: markdownCellText(rawCells[colIndex]),
        isHeader,
      });
    }
    rowIndex += 1;
  };

  if (table.header.length > 0) {
    pushRow(table.header, true);
  }
  for (const row of table.rows) {
    pushRow(row, false);
  }

  return finalizeGrid(cells);
}
