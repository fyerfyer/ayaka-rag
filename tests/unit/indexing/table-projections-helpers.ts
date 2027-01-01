import type { Block } from "../../../src/adapters.js";
import { PROJECTION_CONFIG } from "../../../src/config/index.js";
import type { Table, TableCell } from "../../../src/contracts/documents.js";
import { makeBlockId, makeTableId } from "../../../src/domain/ids.js";

export const documentId = "doc-0123456789abcdef";
export const tableId = makeTableId(documentId, 1, 0);
export const tableBlockId = makeBlockId(documentId, 1, 0);

export function makeTable(overrides: Partial<Table> = {}): Table {
  return {
    id: tableId,
    blockId: tableBlockId,
    documentId,
    pageIndex: 1,
    bbox: [0, 0, 100, 100],
    caption: "Financial summary",
    footnotes: ["All figures in USD millions."],
    nRows: 3,
    nCols: 3,
    headerRows: 1,
    headerCols: 1,
    html: "<table></table>",
    markdown: "| Metric | FY2024 | FY2025 |",
    unit: "",
    scale: 1,
    ...overrides,
  };
}

export function makeCell(
  rowIndex: number,
  colIndex: number,
  text: string,
  overrides: Partial<TableCell> = {},
): TableCell {
  return {
    id: `${tableId}-r${String(rowIndex).padStart(4, "0")}c${String(colIndex).padStart(4, "0")}`,
    tableId,
    documentId,
    rowIndex,
    colIndex,
    rowSpan: 1,
    colSpan: 1,
    text,
    isHeader: rowIndex === 0 || colIndex === 0,
    rowHeaderPath: rowIndex > 0 && colIndex > 0 ? ["Metric"] : [],
    colHeaderPath: rowIndex > 0 && colIndex > 0 ? [colIndex === 1 ? "FY2024" : "FY2025"] : [],
    normalizedText: "",
    numberValue: null,
    unit: "",
    scale: 1,
    ...overrides,
  };
}

export function makeTableBlock(overrides: Partial<Block> = {}): Block {
  return {
    id: tableBlockId,
    documentId,
    pageIndex: 1,
    orderIndex: 0,
    type: "table",
    text: "Metric | FY2024 | FY2025\nRevenue | $1,000 | 25%",
    sectionPath: ["Quarterly Review", "Financial Highlights"],
    bbox: null,
    level: null,
    metadata: {},
    ...overrides,
  };
}

export function standardTableInput() {
  const cells: TableCell[] = [
    makeCell(0, 0, "Metric", {
      rowHeaderPath: [],
      colHeaderPath: [],
      isHeader: true,
    }),
    makeCell(0, 1, "FY2024", {
      rowHeaderPath: ["Metric"],
      colHeaderPath: [],
      isHeader: true,
    }),
    makeCell(0, 2, "FY2025", {
      rowHeaderPath: ["Metric"],
      colHeaderPath: [],
      isHeader: true,
    }),
    makeCell(1, 0, "Revenue", {
      isHeader: true,
      rowHeaderPath: [],
      colHeaderPath: ["Metric"],
    }),
    makeCell(1, 1, "$1,000", {
      isHeader: false,
      rowHeaderPath: ["Revenue"],
      colHeaderPath: ["FY2024"],
    }),
    makeCell(1, 2, "25%", {
      isHeader: false,
      rowHeaderPath: ["Revenue"],
      colHeaderPath: ["FY2025"],
    }),
  ];
  return {
    documentTitle: "Quarterly Review",
    blocks: [makeTableBlock()],
    tables: [makeTable()],
    cells,
    config: PROJECTION_CONFIG.table,
  };
}
