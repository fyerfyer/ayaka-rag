import * as cheerio from "cheerio";
import { marked } from "marked";

interface ParsedTableGridCell {
  rowIndex: number;
  colIndex: number;
  rowSpan: number;
  colSpan: number;
  text: string;
  isHeader: boolean;
  explicitHeader: boolean;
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

const NUMERIC_LIKE_RE =
  /^[($¥€£]?[+-]?[<>≤≥~约±]?\d[\d,]*(?:\.\d+)*(?:\s*(?:%|‰|°|℃|\/|~|-|–|—|至|to)\s*[<>≤≥~约±+-]?\d[\d,]*(?:\.\d+)*)*(?:\s*[A-Za-zμµΩ°℃%‰/²³·.]+)?[)]?$/u;
const CJK_UNIT_NUMERIC_RE =
  /^[¥￥$€£]?[+-]?[<>≤≥~约±]?\d[\d,]*(?:\.\d+)*(?:[ \t]*\p{Script=Han}{1,3}(?:[ \t]*\d[\d,]*(?:\.\d+)?[ \t]*\p{Script=Han}{1,2}){0,3})$/u;
const SHORT_NUMERIC_LABEL_RE = /^[-–—]?\d[\d,.]*(?:\s*[-–—/]\s*\d[\d,.]*)?$/u;
const MAX_HEADER_ROWS = 3;
const HEADER_BODY_NUMERIC_RATIO_MIN = 0.2;

function looksNumericLike(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const compactSpaces = trimmed.replace(/\s+/g, " ");
  return NUMERIC_LIKE_RE.test(compactSpaces) || CJK_UNIT_NUMERIC_RE.test(trimmed);
}

function looksYearLike(text: string): boolean {
  return /^(?:19|20)\d{2}年?$/u.test(text.trim());
}

function looksLabelLike(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return false;
  if (looksNumericLike(trimmed)) return false;
  if (!/[\p{L}]/u.test(trimmed)) return false;
  return !/[。；;]$/u.test(trimmed);
}

function looksHeaderToken(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return false;
  if (looksLabelLike(trimmed) || looksYearLike(trimmed)) return true;
  return SHORT_NUMERIC_LABEL_RE.test(trimmed);
}

function buildCoverage(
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

function uniqueCoveringCells(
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

function numericRatio(cells: readonly ParsedTableGridCell[]): number {
  if (cells.length === 0) return 0;
  return cells.filter((cell) => looksNumericLike(cell.text)).length / cells.length;
}

function averageTextLength(cells: readonly ParsedTableGridCell[]): number {
  if (cells.length === 0) return 0;
  return cells.reduce((sum, cell) => sum + cell.text.trim().length, 0) / cells.length;
}

function inferHeaderRows(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  nRows: number,
): number {
  const maxHeaderRows = Math.min(3, nRows - 1);
  if (maxHeaderRows <= 0) return 0;
  let headerRows = 0;
  let firstMergedRowCellCount = 0;

  // Leading merged rows (colspan/rowspan) with label/year-like text form a grouped header.
  // Data rows can also carry rowspans, so require every cell to look like a header label/year.
  while (headerRows < maxHeaderRows) {
    const cells = uniqueCoveringCells(coverage[headerRows] ?? []);
    if (cells.length === 0) break;
    const hasSpan = cells.some((cell) => cell.colSpan > 1 || cell.rowSpan > 1);
    if (!hasSpan) break;
    if (!cells.every((cell) => looksLabelLike(cell.text) || looksYearLike(cell.text))) break;
    if (headerRows === 0) firstMergedRowCellCount = cells.length;
    headerRows += 1;
  }

  if (headerRows === 0) {
    const firstCells = uniqueCoveringCells(coverage[0] ?? []);
    if (firstCells.length === 0) return 0;
    const firstNumericRatio = numericRatio(firstCells);
    const firstLabelLike =
      firstCells.filter((cell) => looksLabelLike(cell.text)).length / firstCells.length;
    const hasLabelCell = firstCells.some((cell) => looksLabelLike(cell.text));
    const numericCellsAreYears = firstCells.every(
      (cell) => looksLabelLike(cell.text) || looksYearLike(cell.text),
    );
    const firstRowLooksHeader =
      (firstNumericRatio <= 0.25 && firstLabelLike >= 0.8) ||
      (hasLabelCell && numericCellsAreYears);
    if (!firstRowLooksHeader) return 0;

    const bodyCells: ParsedTableGridCell[] = [];
    for (let r = 1; r < nRows; r += 1) {
      bodyCells.push(...uniqueCoveringCells(coverage[r] ?? []));
    }
    if (bodyCells.length === 0) return 0;
    const bodyNumericRatio = numericRatio(bodyCells);
    const firstAvgLen = averageTextLength(firstCells);
    const bodyAvgLen = averageTextLength(bodyCells);
    const allShortLabels = firstCells.every((cell) => cell.text.trim().length <= 24);
    if (
      bodyNumericRatio >= 0.2 ||
      allShortLabels ||
      (firstAvgLen <= 24 && bodyAvgLen >= firstAvgLen * 1.5)
    ) {
      return 1;
    }
    return 0;
  }

  // A grouped header is often followed by one atomic sub-header row.
  if (headerRows < nRows - 1) {
    const nextCells = uniqueCoveringCells(coverage[headerRows] ?? []);
    const nextLabelLike =
      nextCells.length > 0
        ? nextCells.filter((cell) => looksLabelLike(cell.text)).length / nextCells.length
        : 0;
    const remainingCells: ParsedTableGridCell[] = [];
    for (let r = headerRows + 1; r < nRows; r += 1) {
      remainingCells.push(...uniqueCoveringCells(coverage[r] ?? []));
    }
    const nextHeaderLike =
      nextCells.length > 0 &&
      nextCells.every((cell) => looksLabelLike(cell.text) || looksYearLike(cell.text));
    const nextHasYear = nextCells.some((cell) => looksYearLike(cell.text));
    const remainingNumericRatio = numericRatio(remainingCells);
    if (
      nextHeaderLike &&
      ((nextLabelLike >= 0.8 && remainingNumericRatio >= 0.2) ||
        (nextHasYear && firstMergedRowCellCount > 1 && remainingNumericRatio >= 0.25))
    ) {
      headerRows += 1;
    }
  }
  return Math.min(headerRows, nRows - 1);
}

function hasIncompleteHeaderCoverage(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  headerRows: number,
  nCols: number,
): boolean {
  for (let col = 0; col < nCols; col += 1) {
    let hasLabel = false;
    for (let row = 0; row < headerRows; row += 1) {
      const cell = coverage[row]?.[col] ?? null;
      if (cell !== null && cell.text.trim().length > 0) {
        hasLabel = true;
        break;
      }
    }
    if (!hasLabel) return true;
  }
  return false;
}

function bodyNumericRatioFrom(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  startRow: number,
  nRows: number,
): number {
  const cells: ParsedTableGridCell[] = [];
  for (let row = startRow; row < nRows; row += 1) {
    cells.push(...uniqueCoveringCells(coverage[row] ?? []));
  }
  return numericRatio(cells);
}

function headerColumnHasLabel(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  headerRows: number,
  col: number,
): boolean {
  for (let row = 0; row < headerRows; row += 1) {
    const cell = coverage[row]?.[col] ?? null;
    if (cell !== null && cell.text.trim().length > 0) return true;
  }
  return false;
}

function isNumericLikeHeaderAlias(text: string): boolean {
  const trimmed = text.trim();
  return (
    looksNumericLike(trimmed) || looksYearLike(trimmed) || SHORT_NUMERIC_LABEL_RE.test(trimmed)
  );
}

function countNonEmptyHeaderCells(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  headerRows: number,
): number {
  const seen = new Set<ParsedTableGridCell>();
  let count = 0;
  for (let row = 0; row < headerRows; row += 1) {
    for (const cell of uniqueCoveringCells(coverage[row] ?? [])) {
      if (seen.has(cell)) continue;
      seen.add(cell);
      count += 1;
    }
  }
  return count;
}

function firstColumnNumericRatioFrom(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  startRow: number,
  nRows: number,
): number {
  let total = 0;
  let numeric = 0;
  for (let row = startRow; row < nRows; row += 1) {
    const cell = coverage[row]?.[0] ?? null;
    if (cell === null) continue;
    const text = cell.text.trim();
    if (!text) continue;
    total += 1;
    if (looksNumericLike(text)) numeric += 1;
  }
  return total === 0 ? 0 : numeric / total;
}

function inferAdditionalHeaderRows(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  headerRows: number,
  nRows: number,
  nCols: number,
): number {
  if (headerRows <= 0) return headerRows;
  const maxHeaderRows = Math.min(MAX_HEADER_ROWS, nRows - 1);
  let current = headerRows;
  while (current < maxHeaderRows && hasIncompleteHeaderCoverage(coverage, current, nCols)) {
    const candidateCells = uniqueCoveringCells(coverage[current] ?? []);
    if (candidateCells.length === 0) break;
    if (!candidateCells.every((cell) => looksHeaderToken(cell.text))) break;
    const filledUncoveredCols = new Set<number>();
    let numericCollisionWithExistingHeader = false;
    for (const cell of candidateCells) {
      for (let col = cell.colIndex; col < cell.colIndex + cell.colSpan; col += 1) {
        if (col >= nCols) break;
        if (headerColumnHasLabel(coverage, current, col)) {
          if (isNumericLikeHeaderAlias(cell.text)) numericCollisionWithExistingHeader = true;
        } else {
          filledUncoveredCols.add(col);
        }
      }
    }
    if (filledUncoveredCols.size === 0) break;
    // An empty top-left header corner with a row-header first column is a data row,
    // not a sub-header: only filling column 0 (or only colliding numerically with an
    // existing header while filling one column) must not extend header rows.
    if (![...filledUncoveredCols].some((col) => col > 0)) break;
    if (numericCollisionWithExistingHeader && filledUncoveredCols.size === 1) break;
    // A single-cell leading header is typically a table title above key-value rows.
    // Never promote a numeric candidate row below such a title, and when it fills only
    // one missing column require subsequent rows to look like data in the first column
    // (e.g. title + column header row + numeric level rows).
    if (countNonEmptyHeaderCells(coverage, current) === 1) {
      if (candidateCells.some((cell) => isNumericLikeHeaderAlias(cell.text))) break;
      if (
        filledUncoveredCols.size === 1 &&
        firstColumnNumericRatioFrom(coverage, current + 1, nRows) < HEADER_BODY_NUMERIC_RATIO_MIN
      ) {
        break;
      }
    }
    if (current + 1 >= nRows) break;
    if (bodyNumericRatioFrom(coverage, current + 1, nRows) < HEADER_BODY_NUMERIC_RATIO_MIN) {
      break;
    }
    current += 1;
  }
  return current;
}

function inferHeaderCols(
  coverage: Array<Array<ParsedTableGridCell | null>>,
  headerRows: number,
  nRows: number,
  nCols: number,
): number {
  if (nCols < 2 || headerRows >= nRows) return 0;
  const dataRows = nRows - headerRows;
  if (dataRows <= 0) return 0;

  let col0Count = 0;
  let col0LabelCount = 0;
  let col0NumericCount = 0;
  let col0LengthSum = 0;
  let restCount = 0;
  let restNumericCount = 0;
  let restLengthSum = 0;

  for (let r = headerRows; r < nRows; r += 1) {
    const rowCoverage = coverage[r] ?? [];
    const col0 = rowCoverage[0] ?? null;
    if (col0 !== null && col0.text.trim().length > 0) {
      col0Count += 1;
      const text = col0.text.trim();
      col0LengthSum += text.length;
      if (looksNumericLike(text)) col0NumericCount += 1;
      else if (looksLabelLike(text)) col0LabelCount += 1;
    }
    const seen = new Set<ParsedTableGridCell>();
    for (let c = 1; c < nCols; c += 1) {
      const cell = rowCoverage[c] ?? null;
      if (cell === null || seen.has(cell) || cell.text.trim().length === 0) continue;
      seen.add(cell);
      restCount += 1;
      const text = cell.text.trim();
      restLengthSum += text.length;
      if (looksNumericLike(text)) restNumericCount += 1;
    }
  }

  if (col0Count === 0 || restCount === 0) return 0;
  if (col0Count < dataRows * 0.5) return 0;
  const labelRatio = col0LabelCount / col0Count;
  const col0NumericRatio = col0NumericCount / col0Count;
  const restNumericRatio = restNumericCount / restCount;
  if (labelRatio < 0.8 || col0NumericRatio > 0.2) return 0;
  const col0Avg = col0LengthSum / col0Count;
  const restAvg = restLengthSum / restCount;
  if (restNumericRatio >= 0.25 || (col0Avg <= 24 && restAvg >= col0Avg * 1.2)) return 1;
  return 0;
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

  // Explicit header markup may contain empty placeholder rows/cells (e.g. generated
  // from a blank Markdown header row). Ignore empty trailing header rows instead of
  // turning them into phantom header labels.
  while (headerRows > 0) {
    const covering = uniqueCoveringCells(coverage[headerRows - 1] ?? []);
    if (covering.length > 0) break;
    headerRows -= 1;
  }

  if (!hadExplicitHeaderCell) {
    if (headerRows === 0) headerRows = inferHeaderRows(coverage, nRows);
    headerRows = inferAdditionalHeaderRows(coverage, headerRows, nRows, nCols);
    if (headerCols === 0) headerCols = inferHeaderCols(coverage, headerRows, nRows, nCols);
  } else if (hasMeaningfulExplicitHeader) {
    headerRows = inferAdditionalHeaderRows(coverage, headerRows, nRows, nCols);
    if (headerCols === 0 && hasIncompleteHeaderCoverage(coverage, headerRows, nCols)) {
      headerCols = inferHeaderCols(coverage, headerRows, nRows, nCols);
    }
  } else if (headerRows === 0 && headerCols === 0) {
    // Empty explicit header markup carries no semantic labels; still allow row-header
    // inference for key-value tables without inventing a column header row.
    headerCols = inferHeaderCols(coverage, headerRows, nRows, nCols);
  }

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

export function extractHtmlTableCaption(html: string): string {
  if (!/<caption/i.test(html)) return "";
  const $ = cheerio.load(html);
  const caption = $("caption").first();
  if (caption.length === 0) return "";
  return collapseWhitespace(caption.text());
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
      const explicitHeader =
        $cell.is("th") || $cell.closest("thead").length > 0 || $cell.attr("scope") !== undefined;
      const rowSpan = parseSpan($cell.attr("rowspan"));
      const colSpan = parseSpan($cell.attr("colspan"));
      const text = collapseWhitespace($cell.text());

      const cell: ParsedTableGridCell = {
        rowIndex,
        colIndex: colCursor,
        rowSpan,
        colSpan,
        text,
        isHeader: explicitHeader,
        explicitHeader,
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
        explicitHeader: isHeader,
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
