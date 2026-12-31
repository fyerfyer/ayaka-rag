import { describe, expect, it } from "vitest";
import { PROJECTION_CONFIG, PROJECTION_VERSION } from "../../src/config/index.js";
import { buildDocumentChunks } from "../../src/indexing/chunking.js";
import { buildTableProjectionChunks } from "../../src/indexing/table-projections.js";
import {
  type Block,
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeTableId,
  type Table,
  type TableCell,
} from "../../src/models.js";
import { loadLanguageResource } from "../../src/resources.js";

const documentId = "doc-0123456789abcdef";
const tableId = makeTableId(documentId, 1, 0);
const tableBlockId = makeBlockId(documentId, 1, 0);

function makeTable(overrides: Partial<Table> = {}): Table {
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

function makeCell(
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

function makeTableBlock(overrides: Partial<Block> = {}): Block {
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

function standardTableInput() {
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

describe("table projections", () => {
  it("exposes fixed projection configuration and version", () => {
    expect(PROJECTION_VERSION).toBe("4");
    expect(PROJECTION_CONFIG).toEqual({
      version: "4",
      table: {
        strategy: "schema_row_cell",
        schemaMaxChars: 2400,
        rowMaxChars: 1200,
        cellMaxChars: 600,
        maxRowsPerTable: 500,
        maxCellsPerTable: 2000,
      },
      multimodal: {
        strategy: "inline_neighbor",
        fallbackChunkType: "image",
        maxBoundImagesPerChunk: 2,
        maxBindingChars: 600,
      },
    });
  });

  it("projects schema and row chunks using raw text and structural header paths", () => {
    const drafts = buildTableProjectionChunks(standardTableInput());
    expect(drafts.map((draft) => draft.chunkType)).toEqual(["table_schema", "table_row"]);
    const schema = drafts[0];
    const row = drafts[1];
    if (!schema || !row) throw new Error("expected drafts");

    expect(schema.text).toContain("Quarterly Review");
    expect(schema.text).toContain("Financial summary");
    expect(schema.text).toContain("columns: FY2024 | FY2025");
    expect(schema.text).not.toContain("columns: Revenue");
    expect(schema.text).toContain("rows:");
    expect(schema.text).toContain("Revenue");
    expect(schema.text).toContain("notes: All figures in USD millions.");
    expect(schema).toMatchObject({
      tableId,
      rowIndex: null,
      unit: "",
      blockIds: [tableBlockId],
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["Quarterly Review", "Financial Highlights"],
      metadata: { projection: "table_schema", tableId },
    });
    expect(schema.cellIds).toContain(`${tableId}-r0000c0000`);
    expect(schema.cellIds).toContain(`${tableId}-r0001c0000`);
    expect(schema.headerPath).toContain("FY2024");

    expect(row.text).toContain("Financial summary");
    expect(row.text).toContain("Revenue");
    expect(row.text).toContain("FY2024: $1,000");
    expect(row.text).toContain("FY2025: 25%");
    expect(row).toMatchObject({
      tableId,
      rowIndex: 1,
      cellIds: [`${tableId}-r0001c0000`, `${tableId}-r0001c0001`, `${tableId}-r0001c0002`],
      headerPath: ["FY2024", "FY2025"],
      unit: "",
      metadata: { projection: "table_row", tableId, rowIndex: 1 },
    });

    expect(row.text).toContain("FY2024: $1,000");
    expect(row.metadata).not.toHaveProperty("numberValue");
    expect(row.metadata).not.toHaveProperty("unit");
    expect(row.metadata).not.toHaveProperty("scale");
  });

  it("uses language resource labels for schema/row text and column fallback prefixes", () => {
    const input = standardTableInput();
    const cells = input.cells.map((cell) =>
      cell.isHeader ? cell : { ...cell, colHeaderPath: [] },
    );
    const en = loadLanguageResource("en").tableProjection;
    const zh = loadLanguageResource("zh").tableProjection;

    const enDrafts = buildTableProjectionChunks({ ...input, cells, labels: en });
    const enSchema = enDrafts.find((draft) => draft.chunkType === "table_schema");
    const enRow = enDrafts.find((draft) => draft.chunkType === "table_row");
    expect(enSchema?.text).toContain("columns: FY2024 | FY2025");
    expect(enSchema?.text).toContain("rows: Revenue");
    expect(enSchema?.text).toContain("notes: All figures in USD millions.");
    expect(enRow?.text).toContain("col1: $1,000");
    expect(enRow?.text).toContain("col2: 25%");

    const zhDrafts = buildTableProjectionChunks({ ...input, cells, labels: zh });
    const zhSchema = zhDrafts.find((draft) => draft.chunkType === "table_schema");
    const zhRow = zhDrafts.find((draft) => draft.chunkType === "table_row");
    expect(zhSchema?.text).toContain("列: FY2024 | FY2025");
    expect(zhSchema?.text).toContain("行: Revenue");
    expect(zhSchema?.text).toContain("注释: All figures in USD millions.");
    expect(zhRow?.text).toContain("列1: $1,000");
    expect(zhRow?.text).toContain("列2: 25%");

    const chunks = buildDocumentChunks({
      documentId,
      blocks: [makeTableBlock()],
      tables: input.tables,
      cells,
      documentTitle: "Quarterly Review",
      tableProjectionLabels: zh,
    });
    expect(chunks.find((chunk) => chunk.chunkType === "table_schema")?.text).toContain(
      "列: FY2024 | FY2025",
    );
  });

  it("chunks table blocks without canonical Table records as text fallback without double indexing", () => {
    const fallbackBlockId = makeBlockId(documentId, 1, 2);
    const fallbackBlock: Block = {
      id: fallbackBlockId,
      documentId,
      pageIndex: 1,
      orderIndex: 2,
      type: "table",
      text: "Plain table fallback\nSecond row text",
      sectionPath: ["Appendix"],
      bbox: null,
      level: null,
      metadata: { original_type: "table" },
    };
    const input = standardTableInput();
    const chunks = buildDocumentChunks({
      documentId,
      blocks: [makeTableBlock(), fallbackBlock],
      tables: input.tables,
      cells: input.cells,
      documentTitle: "Quarterly Review",
    });
    const fallbackChunks = chunks.filter((chunk) => chunk.metadata.tableFallback === true);
    expect(fallbackChunks).toHaveLength(1);
    expect(fallbackChunks[0]).toMatchObject({
      chunkType: "text",
      text: "Plain table fallback\nSecond row text",
      blockIds: [fallbackBlockId],
      metadata: { tableFallback: true },
    });
    expect(
      chunks.some((chunk) => chunk.chunkType === "text" && chunk.blockIds.includes(tableBlockId)),
    ).toBe(false);
    expect(chunks.filter((chunk) => chunk.chunkType.startsWith("table_"))).toHaveLength(2);

    const emptyFallback = buildDocumentChunks({
      documentId,
      blocks: [{ ...fallbackBlock, id: makeBlockId(documentId, 1, 3), text: "   \n" }],
      tables: [],
      cells: [],
    });
    expect(emptyFallback).toEqual([]);

    const splitChunks = buildDocumentChunks({
      documentId,
      blocks: [
        {
          ...fallbackBlock,
          id: makeBlockId(documentId, 1, 4),
          text: "First fallback sentence. Second fallback sentence.",
        },
      ],
      tables: [],
      cells: [],
      maxChars: 25,
    });
    expect(splitChunks.length).toBeGreaterThan(1);
    expect(splitChunks.every((chunk) => chunk.metadata.tableFallback === true)).toBe(true);
    expect(splitChunks.every((chunk) => chunk.metadata.split === true)).toBe(true);
  });

  it("keeps row header paths for columns whose data cell is empty", () => {
    const input = standardTableInput();
    const cells = input.cells.map((cell) => {
      if (cell.rowIndex === 1 && cell.colIndex === 1) {
        return { ...cell, text: "" };
      }
      return cell;
    });
    input.cells = cells;
    const drafts = buildTableProjectionChunks(input);
    const row = drafts.find((draft) => draft.chunkType === "table_row");
    expect(row?.headerPath).toEqual(["FY2024", "FY2025"]);
    expect(row?.text).not.toContain("FY2024:");
    expect(row?.text).toContain("FY2025: 25%");
  });

  it("truncates schema, row, and cell text to fixed budgets with metadata flags", () => {
    const long = "x".repeat(5000);
    const input = standardTableInput();
    const shortCells = input.cells.filter((cell) => !(cell.rowIndex === 1 && cell.colIndex === 1));
    shortCells.push(
      makeCell(1, 1, long, {
        isHeader: false,
        rowHeaderPath: ["Revenue"],
        colHeaderPath: ["FY2024"],
      }),
    );
    input.tables = [makeTable({ caption: long, footnotes: [long] })];
    input.cells = shortCells;
    const drafts = buildTableProjectionChunks(input);
    const schema = drafts.find((draft) => draft.chunkType === "table_schema");
    const row = drafts.find((draft) => draft.chunkType === "table_row");
    const cell = drafts.find((draft) => draft.chunkType === "table_cell");
    if (!schema || !row || !cell) throw new Error("expected drafts");
    expect(schema.text.length).toBeLessThanOrEqual(2400);
    expect(schema.metadata.truncated).toBe(true);
    expect(row.text.length).toBeLessThanOrEqual(1200);
    expect(row.metadata.truncated).toBe(true);
    expect(cell.text.length).toBeLessThanOrEqual(600);
    expect(cell.metadata.truncated).toBe(true);
  });

  it("applies deterministic row caps for oversized tables without cell noise", () => {
    const rows = 505;
    const cols = 5;
    const cells: TableCell[] = [];
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        cells.push(
          makeCell(r, c, `cell-${r}-${c}`, {
            isHeader: r === 0 || c === 0,
            rowHeaderPath: r > 0 && c > 0 ? [`Row${r}`] : [],
            colHeaderPath: r > 0 && c > 0 ? [`Col${c}`] : [],
          }),
        );
      }
    }
    const drafts = buildTableProjectionChunks({
      documentTitle: "Big",
      blocks: [makeTableBlock({ pageIndex: 1 })],
      tables: [
        makeTable({
          nRows: rows,
          nCols: cols,
          caption: "Big table",
          footnotes: [],
          headerCols: 1,
          headerRows: 1,
        }),
      ],
      cells,
      config: PROJECTION_CONFIG.table,
    });
    const rowDrafts = drafts.filter((draft) => draft.chunkType === "table_row");
    const cellDrafts = drafts.filter((draft) => draft.chunkType === "table_cell");
    expect(rowDrafts).toHaveLength(500);
    expect(rowDrafts[0]?.rowIndex).toBe(1);
    expect(rowDrafts.at(-1)?.rowIndex).toBe(500);
    expect(cellDrafts).toHaveLength(0);
  });

  it("emits table_cell fallback only for cells omitted by a truncated row and caps them", () => {
    const cells: TableCell[] = [];
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        cells.push(
          makeCell(r, c, c === 0 ? `Row${r}` : `${"x".repeat(180)}-${r}-${c}`, {
            isHeader: r === 0 || c === 0,
            rowHeaderPath: r > 0 && c > 0 ? [`Row${r}`] : [],
            colHeaderPath: r > 0 && c > 0 ? [`Col${c}`] : [],
          }),
        );
      }
    }
    const drafts = buildTableProjectionChunks({
      documentTitle: "Overflow",
      blocks: [makeTableBlock()],
      tables: [
        makeTable({ caption: "Overflow table", footnotes: [], headerCols: 1, headerRows: 1 }),
      ],
      cells,
      config: { ...PROJECTION_CONFIG.table, rowMaxChars: 260, maxCellsPerTable: 2 },
    });
    const rowDrafts = drafts.filter((draft) => draft.chunkType === "table_row");
    const cellDrafts = drafts.filter((draft) => draft.chunkType === "table_cell");
    expect(rowDrafts).toHaveLength(2);
    expect(rowDrafts.every((draft) => draft.metadata.truncated === true)).toBe(true);
    expect(cellDrafts).toHaveLength(2);
    expect(cellDrafts[0]?.metadata).toMatchObject({
      projection: "table_cell",
      tableId,
      rowIndex: 1,
      colIndex: 2,
    });
    expect(cellDrafts[1]?.metadata).toMatchObject({
      projection: "table_cell",
      tableId,
      rowIndex: 1,
      colIndex: 3,
    });
  });

  it("keeps identical rendered cell lines for distinct cells in the same row", () => {
    const cells: TableCell[] = [
      makeCell(0, 0, "Dragon", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(0, 1, "Damage Type", {
        isHeader: true,
        rowHeaderPath: [],
        colHeaderPath: [],
      }),
      makeCell(0, 2, "Dragon", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(0, 3, "Damage Type", {
        isHeader: true,
        rowHeaderPath: [],
        colHeaderPath: [],
      }),
      makeCell(1, 0, "Brass", {
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Dragon"],
      }),
      makeCell(1, 1, "Fire", {
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Damage Type"],
      }),
      makeCell(1, 2, "Red", {
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Dragon"],
      }),
      makeCell(1, 3, "Fire", {
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Damage Type"],
      }),
    ];
    const drafts = buildTableProjectionChunks({
      documentTitle: "Dragons",
      blocks: [makeTableBlock()],
      tables: [
        makeTable({
          caption: "",
          footnotes: [],
          nRows: 2,
          nCols: 4,
          headerRows: 1,
          headerCols: 0,
        }),
      ],
      cells,
      config: PROJECTION_CONFIG.table,
    });
    const row = drafts.find((draft) => draft.chunkType === "table_row");
    if (row === undefined) throw new Error("expected row draft");
    expect(row.text.split("\n")).toEqual([
      "Financial Highlights",
      "Dragon: Brass",
      "Damage Type: Fire",
      "Dragon: Red",
      "Damage Type: Fire",
    ]);
    expect(row.text.split("\n").filter((line) => line === "Damage Type: Fire")).toHaveLength(2);
    expect(row.cellIds).toEqual(cells.filter((cell) => cell.rowIndex === 1).map((cell) => cell.id));
  });

  it("dedupes repeated metadata caption and row label lines", () => {
    const input = standardTableInput();
    input.tables = [makeTable({ caption: "Revenue" })];
    const drafts = buildTableProjectionChunks(input);
    const row = drafts.find((draft) => draft.chunkType === "table_row");
    expect(row?.text.split("\n").filter((line) => line === "Revenue")).toHaveLength(1);
  });

  it("handles empty tables and header-only tables deterministically", () => {
    const emptyCells = [
      makeCell(0, 0, "", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
    ];
    expect(
      buildTableProjectionChunks({
        documentTitle: "Empty",
        blocks: [makeTableBlock()],
        tables: [makeTable({ caption: "", footnotes: [] })],
        cells: emptyCells,
        config: PROJECTION_CONFIG.table,
      }),
    ).toEqual([]);

    const headerOnly = buildTableProjectionChunks({
      documentTitle: "Header Only",
      blocks: [makeTableBlock()],
      tables: [makeTable({ caption: "Cap", footnotes: [] })],
      cells: [makeCell(0, 0, "Metric", { isHeader: true })],
      config: PROJECTION_CONFIG.table,
    });
    expect(headerOnly.map((draft) => draft.chunkType)).toEqual(["table_schema"]);
    expect(headerOnly[0]?.text).toContain("Cap");
  });

  it("propagates rowSpan data labels to continuation table_row projections", () => {
    const cells: TableCell[] = [
      makeCell(0, 0, "Category", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(0, 1, "Name", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(0, 2, "Value", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(1, 0, "1.1.1", {
        rowSpan: 2,
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Category"],
      }),
      makeCell(1, 1, "Cable Name", {
        rowSpan: 2,
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Name"],
      }),
      makeCell(1, 2, "10D", {
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Value"],
      }),
      makeCell(2, 2, "12.5D", {
        isHeader: false,
        rowHeaderPath: [],
        colHeaderPath: ["Value"],
      }),
    ];
    const snapshot = JSON.parse(JSON.stringify(cells)) as TableCell[];
    const drafts = buildTableProjectionChunks({
      documentTitle: "Spec",
      blocks: [makeTableBlock({ sectionPath: ["Spec", "Section"] })],
      tables: [
        makeTable({
          caption: "",
          footnotes: [],
          nRows: 3,
          nCols: 3,
          headerRows: 1,
          headerCols: 0,
        }),
      ],
      cells,
      config: PROJECTION_CONFIG.table,
    });
    const rows = drafts.filter((draft) => draft.chunkType === "table_row");
    expect(rows.map((draft) => draft.rowIndex)).toEqual([1, 2]);
    expect(rows[0]?.text.split("\n")).toEqual([
      "Section",
      "Category: 1.1.1",
      "Name: Cable Name",
      "Value: 10D",
    ]);
    expect(rows[1]?.text.split("\n")).toEqual([
      "Section",
      "Category: 1.1.1",
      "Name: Cable Name",
      "Value: 12.5D",
    ]);
    expect(rows[1]?.cellIds).toEqual([
      `${tableId}-r0001c0000`,
      `${tableId}-r0001c0001`,
      `${tableId}-r0002c0002`,
    ]);
    expect(cells).toEqual(snapshot);

    const headerCellId = `${tableId}-r0001c0000`;
    const headerRowSpanCells: TableCell[] = [
      makeCell(0, 0, "Group", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(0, 1, "Metric", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(0, 2, "Value", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
      makeCell(1, 0, "G1", {
        rowSpan: 2,
        isHeader: true,
        rowHeaderPath: [],
        colHeaderPath: ["Group"],
      }),
      makeCell(1, 1, "A", { isHeader: false, rowHeaderPath: ["G1"], colHeaderPath: ["Metric"] }),
      makeCell(1, 2, "1", { isHeader: false, rowHeaderPath: ["G1"], colHeaderPath: ["Value"] }),
      makeCell(2, 1, "B", { isHeader: false, rowHeaderPath: ["G1"], colHeaderPath: ["Metric"] }),
      makeCell(2, 2, "2", { isHeader: false, rowHeaderPath: ["G1"], colHeaderPath: ["Value"] }),
    ];
    const headerRowSpanDrafts = buildTableProjectionChunks({
      documentTitle: "Spec",
      blocks: [makeTableBlock({ sectionPath: ["Spec", "Section"] })],
      tables: [
        makeTable({
          caption: "",
          footnotes: [],
          nRows: 3,
          nCols: 3,
          headerRows: 1,
          headerCols: 1,
        }),
      ],
      cells: headerRowSpanCells,
      config: PROJECTION_CONFIG.table,
    });
    const headerRowSpanRows = headerRowSpanDrafts.filter(
      (draft) => draft.chunkType === "table_row",
    );
    expect(headerRowSpanRows[1]?.text.split("\n")).toEqual([
      "Section",
      "G1",
      "Metric: B",
      "Value: 2",
    ]);
    expect(headerRowSpanRows[1]?.cellIds).toContain(headerCellId);

    const clamped = buildTableProjectionChunks({
      documentTitle: "Clamp",
      blocks: [makeTableBlock({ sectionPath: ["Clamp"] })],
      tables: [
        makeTable({
          caption: "",
          footnotes: [],
          nRows: 2,
          nCols: 2,
          headerRows: 1,
          headerCols: 0,
        }),
      ],
      cells: [
        makeCell(0, 0, "A", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
        makeCell(0, 1, "B", { isHeader: true, rowHeaderPath: [], colHeaderPath: [] }),
        makeCell(1, 0, "x", {
          rowSpan: 99,
          isHeader: false,
          rowHeaderPath: [],
          colHeaderPath: ["A"],
        }),
        makeCell(1, 1, "y", { isHeader: false, rowHeaderPath: [], colHeaderPath: ["B"] }),
      ],
      config: PROJECTION_CONFIG.table,
    });
    expect(
      clamped.filter((draft) => draft.chunkType === "table_row").map((draft) => draft.rowIndex),
    ).toEqual([1]);
  });

  it("includes nearest section heading and caption context in schema, row, and fallback cell chunks", () => {
    const input = standardTableInput();
    input.blocks = [makeTableBlock()];
    input.tables = [makeTable({ caption: "Financial summary", footnotes: [] })];
    const drafts = buildTableProjectionChunks(input);
    const schema = drafts.find((draft) => draft.chunkType === "table_schema");
    const row = drafts.find((draft) => draft.chunkType === "table_row");
    expect(schema?.text).toContain("Quarterly Review | Financial summary | Financial Highlights");
    expect(row?.text.split("\n").slice(0, 3)).toEqual([
      "Financial summary",
      "Financial Highlights",
      "Revenue",
    ]);

    const deduped = buildTableProjectionChunks({
      ...input,
      blocks: [makeTableBlock({ sectionPath: ["Quarterly Review", "Financial summary"] })],
      tables: [makeTable({ caption: "Financial summary", footnotes: [] })],
    });
    expect(
      deduped
        .find((draft) => draft.chunkType === "table_row")
        ?.text.split("\n")
        .filter((line) => line === "Financial summary"),
    ).toHaveLength(1);

    const noCaption = buildTableProjectionChunks({
      ...input,
      blocks: [makeTableBlock()],
      tables: [makeTable({ caption: "", footnotes: [] })],
    });
    const noCaptionSchema = noCaption.find((draft) => draft.chunkType === "table_schema");
    const noCaptionRow = noCaption.find((draft) => draft.chunkType === "table_row");
    expect(noCaptionSchema?.text).toContain("Quarterly Review | Financial Highlights");
    expect(noCaptionRow?.text.split("\n")[0]).toBe("Financial Highlights");

    const headingDeduped = buildTableProjectionChunks({
      ...input,
      blocks: [makeTableBlock({ sectionPath: ["Quarterly Review"] })],
      tables: [makeTable({ caption: "Financial summary", footnotes: [] })],
    });
    expect(headingDeduped.find((draft) => draft.chunkType === "table_row")?.text).not.toContain(
      "Quarterly Review\n",
    );

    const longCell = "x".repeat(400);
    const overflow = buildTableProjectionChunks({
      ...input,
      blocks: [makeTableBlock()],
      tables: [makeTable({ caption: "Cap", footnotes: [] })],
      cells: [
        ...input.cells.filter((cell) => !(cell.rowIndex === 1 && cell.colIndex === 1)),
        makeCell(1, 1, longCell, {
          isHeader: false,
          rowHeaderPath: ["Revenue"],
          colHeaderPath: ["FY2024"],
        }),
      ],
      config: { ...PROJECTION_CONFIG.table, rowMaxChars: 120, cellMaxChars: 600 },
    });
    const cellDraft = overflow.find((draft) => draft.chunkType === "table_cell");
    expect(cellDraft?.text).toContain("Cap");
    expect(cellDraft?.text).toContain("Financial Highlights");
    expect(cellDraft?.text).toContain("Revenue");
  });

  it("drops heading-only text chunks while table projections keep heading context", () => {
    const input = standardTableInput();
    const headingBlock: Block = {
      id: makeBlockId(documentId, 1, 1),
      documentId,
      pageIndex: 1,
      orderIndex: 0,
      type: "heading",
      text: "Financial Highlights",
      sectionPath: ["Quarterly Review", "Financial Highlights"],
      bbox: null,
      level: null,
      metadata: {},
    };
    const chunks = buildDocumentChunks({
      documentId,
      blocks: [headingBlock, makeTableBlock({ orderIndex: 1 })],
      tables: input.tables,
      cells: input.cells,
      documentTitle: "Quarterly Review",
    });
    expect(chunks.map((chunk) => chunk.chunkType)).toEqual(["table_schema", "table_row"]);
    expect(chunks.every((chunk) => chunk.chunkType !== "text")).toBe(true);
    const row = chunks.find((chunk) => chunk.chunkType === "table_row");
    const schema = chunks.find((chunk) => chunk.chunkType === "table_schema");
    expect(row?.text).toContain("Financial Highlights");
    expect(schema?.sectionPath).toEqual(["Quarterly Review", "Financial Highlights"]);
  });

  it("orchestrates text, table, and final chunk ids/hashes via buildDocumentChunks", () => {
    const input = standardTableInput();
    const chunks = buildDocumentChunks({
      documentId,
      blocks: [
        makeTableBlock(),
        {
          id: makeBlockId(documentId, 1, 1),
          documentId,
          pageIndex: 1,
          orderIndex: 1,
          type: "text",
          text: "Revenue grew. Body text.",
          sectionPath: ["Quarterly Review", "Financial Highlights"],
          bbox: null,
          level: null,
          metadata: {},
        },
      ],
      tables: input.tables,
      cells: input.cells,
      documentTitle: "Quarterly Review",
    });
    expect(chunks.map((chunk) => chunk.chunkType)).toEqual(["text", "table_schema", "table_row"]);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual([0, 1, 2]);
    expect(chunks.map((chunk) => chunk.id)).toEqual(
      [0, 1, 2].map((index) => makeChunkId(documentId, index)),
    );
    expect(chunks[0]?.embeddingText).toBe(
      "Quarterly Review | Financial Highlights\nRevenue grew. Body text.",
    );
    expect(chunks[1]?.embeddingText).toBe(chunks[1]?.text);
    expect(chunks[1]?.embeddingText).toContain("Quarterly Review | Financial summary");
    expect(chunks[1]?.contentHash).toBe(makeChunkContentHash(chunks[1]?.text ?? ""));
    expect(chunks[2]?.embeddingText).toBe(
      "Quarterly Review\nFinancial summary\nFinancial Highlights\nRevenue\nFY2024: $1,000\nFY2025: 25%",
    );
    expect(chunks[2]?.text).toContain("Financial Highlights");
    expect(chunks[2]?.embeddingText.match(/Financial Highlights/g)).toHaveLength(1);
    expect(chunks[2]?.embeddingText.match(/Quarterly Review/g)).toHaveLength(1);
    expect(
      buildDocumentChunks({
        documentId,
        blocks: [
          makeTableBlock(),
          {
            id: makeBlockId(documentId, 1, 1),
            documentId,
            pageIndex: 1,
            orderIndex: 1,
            type: "text",
            text: "Revenue grew. Body text.",
            sectionPath: ["Quarterly Review", "Financial Highlights"],
            bbox: null,
            level: null,
            metadata: {},
          },
        ],
        tables: input.tables,
        cells: input.cells,
        documentTitle: "Quarterly Review",
      }),
    ).toEqual(chunks);
  });
});
