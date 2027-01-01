import { describe, expect, it } from "vitest";
import type { Block } from "../../../src/adapters.js";
import { PROJECTION_CONFIG } from "../../../src/config/index.js";
import type { TableCell } from "../../../src/contracts/documents.js";
import { makeBlockId, makeChunkContentHash, makeChunkId } from "../../../src/domain/ids.js";
import { buildDocumentChunks } from "../../../src/indexing/chunking/index.js";
import { buildTableProjectionChunks } from "../../../src/indexing/table-projections.js";
import {
  documentId,
  makeCell,
  makeTable,
  makeTableBlock,
  standardTableInput,
  tableId,
} from "./table-projections-helpers.js";

describe("table projections", () => {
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
