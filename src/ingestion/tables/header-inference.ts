import { uniqueCoveringCells } from "./coverage.js";
import type { ParsedTableGridCell } from "./types.js";

export const HEADER_INFERENCE_POLICY = {
  maxHeaderRows: 3,
  maxHeaderLabelChars: 80,
  shortLabelMaxChars: 24,
  bodyNumericRatioMin: 0.2,
  firstRowNumericRatioMax: 0.25,
  firstRowLabelRatioMin: 0.8,
  subheaderLabelRatioMin: 0.8,
  subheaderYearNumericRatioMin: 0.25,
  headerColumnLabelRatioMin: 0.8,
  headerColumnNumericRatioMax: 0.2,
  headerColumnBodyNumericRatioMin: 0.25,
  headerColumnLengthRatioMin: 1.2,
  firstRowLengthRatioMin: 1.5,
} as const;

const NUMERIC_LIKE_RE =
  /^[($¥€£]?[+-]?[<>≤≥~约±]?\d[\d,]*(?:\.\d+)*(?:\s*(?:%|‰|°|℃|\/|~|-|–|—|至|to)\s*[<>≤≥~约±+-]?\d[\d,]*(?:\.\d+)*)*(?:\s*[A-Za-zμµΩ°℃%‰/²³·.]+)?[)]?$/u;
const CJK_UNIT_NUMERIC_RE =
  /^[¥￥$€£]?[+-]?[<>≤≥~约±]?\d[\d,]*(?:\.\d+)*(?:[ \t]*\p{Script=Han}{1,3}(?:[ \t]*\d[\d,]*(?:\.\d+)?[ \t]*\p{Script=Han}{1,2}){0,3})$/u;
const SHORT_NUMERIC_LABEL_RE = /^[-–—]?\d[\d,.]*(?:\s*[-–—/]\s*\d[\d,.]*)?$/u;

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
  if (trimmed.length === 0 || trimmed.length > HEADER_INFERENCE_POLICY.maxHeaderLabelChars) {
    return false;
  }
  if (looksNumericLike(trimmed)) return false;
  if (!/[\p{L}]/u.test(trimmed)) return false;
  return !/[。；;]$/u.test(trimmed);
}

function looksHeaderToken(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > HEADER_INFERENCE_POLICY.maxHeaderLabelChars) {
    return false;
  }
  if (looksLabelLike(trimmed) || looksYearLike(trimmed)) return true;
  return SHORT_NUMERIC_LABEL_RE.test(trimmed);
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
  const maxHeaderRows = Math.min(HEADER_INFERENCE_POLICY.maxHeaderRows, nRows - 1);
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
      (firstNumericRatio <= HEADER_INFERENCE_POLICY.firstRowNumericRatioMax &&
        firstLabelLike >= HEADER_INFERENCE_POLICY.firstRowLabelRatioMin) ||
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
    const allShortLabels = firstCells.every(
      (cell) => cell.text.trim().length <= HEADER_INFERENCE_POLICY.shortLabelMaxChars,
    );
    if (
      bodyNumericRatio >= HEADER_INFERENCE_POLICY.bodyNumericRatioMin ||
      allShortLabels ||
      (firstAvgLen <= HEADER_INFERENCE_POLICY.shortLabelMaxChars &&
        bodyAvgLen >= firstAvgLen * HEADER_INFERENCE_POLICY.firstRowLengthRatioMin)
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
      ((nextLabelLike >= HEADER_INFERENCE_POLICY.subheaderLabelRatioMin &&
        remainingNumericRatio >= HEADER_INFERENCE_POLICY.bodyNumericRatioMin) ||
        (nextHasYear &&
          firstMergedRowCellCount > 1 &&
          remainingNumericRatio >= HEADER_INFERENCE_POLICY.subheaderYearNumericRatioMin))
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
  const maxHeaderRows = Math.min(HEADER_INFERENCE_POLICY.maxHeaderRows, nRows - 1);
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
        firstColumnNumericRatioFrom(coverage, current + 1, nRows) <
          HEADER_INFERENCE_POLICY.bodyNumericRatioMin
      ) {
        break;
      }
    }
    if (current + 1 >= nRows) break;
    if (
      bodyNumericRatioFrom(coverage, current + 1, nRows) <
      HEADER_INFERENCE_POLICY.bodyNumericRatioMin
    ) {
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
  if (
    labelRatio < HEADER_INFERENCE_POLICY.headerColumnLabelRatioMin ||
    col0NumericRatio > HEADER_INFERENCE_POLICY.headerColumnNumericRatioMax
  ) {
    return 0;
  }
  const col0Avg = col0LengthSum / col0Count;
  const restAvg = restLengthSum / restCount;
  if (
    restNumericRatio >= HEADER_INFERENCE_POLICY.headerColumnBodyNumericRatioMin ||
    (col0Avg <= HEADER_INFERENCE_POLICY.shortLabelMaxChars &&
      restAvg >= col0Avg * HEADER_INFERENCE_POLICY.headerColumnLengthRatioMin)
  ) {
    return 1;
  }
  return 0;
}

export interface HeaderInferenceInput {
  coverage: Array<Array<ParsedTableGridCell | null>>;
  nRows: number;
  nCols: number;
  headerRows: number;
  headerCols: number;
  hadExplicitHeaderCell: boolean;
  hasMeaningfulExplicitHeader: boolean;
}

export function applyHeaderInference(input: HeaderInferenceInput): {
  headerRows: number;
  headerCols: number;
} {
  const { coverage, nRows, nCols, hadExplicitHeaderCell, hasMeaningfulExplicitHeader } = input;
  let { headerRows, headerCols } = input;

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
  return { headerRows, headerCols };
}
