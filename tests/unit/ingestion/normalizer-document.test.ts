import { describe, expect, it } from "vitest";
import {
  makeBlockId,
  makeFigureId,
  makeTableCellId,
  makeTableId,
} from "../../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../../src/domain/versions.js";
import { normalizeParsed } from "../../../src/ingestion/normalizer/index.js";
import {
  baseInput,
  documentId,
  structuredContent,
  tableBlockText,
  tableHtml,
  tableMarkdown,
} from "./normalizer-helpers.js";

describe("normalizeParsed", () => {
  it("normalizes the static MinerU structured content fixture with auxiliary HTML table", () => {
    const aux = {
      schema: "docvortex.middle",
      schema_version: "2.0",
      pages: [
        {
          page_idx: 0,
          blocks: [{ type: "table", html: tableHtml }],
        },
      ],
    };
    const doc = normalizeParsed(
      baseInput(structuredContent, { auxiliaryPayload: aux, genericTitlePrefixes: [] }),
    );

    expect(NORMALIZER_VERSION).toBe("6");
    expect(doc.title).toBe("Quarterly Review");
    expect(doc.metadata).toEqual({ schema: "docvortex.middle", schemaVersion: "2.0" });
    expect(doc.pages).toEqual([
      { documentId, pageIndex: 1, width: 612, height: 792 },
      { documentId, pageIndex: 2, width: 612, height: 792 },
    ]);

    expect(doc.blocks.map((block) => block.type)).toEqual([
      "title",
      "heading",
      "text",
      "heading",
      "text",
      "table",
      "image",
      "aside",
      "heading",
      "list",
      "footnote",
      "page_number",
    ]);

    const sectionOverview = ["Quarterly Review", "Overview"];
    const sectionHighlights = ["Quarterly Review", "Overview", "Financial Highlights"];
    const sectionOutlook = ["Quarterly Review", "Outlook"];

    expect(doc.blocks.map((block) => block.sectionPath)).toEqual([
      ["Quarterly Review"],
      sectionOverview,
      sectionOverview,
      sectionHighlights,
      sectionHighlights,
      sectionHighlights,
      sectionHighlights,
      sectionHighlights,
      sectionOutlook,
      sectionOutlook,
      sectionOutlook,
      sectionOutlook,
    ]);
    expect(doc.blocks.map((block) => block.level)).toEqual([
      1,
      2,
      null,
      3,
      null,
      null,
      null,
      null,
      2,
      null,
      null,
      null,
    ]);

    // IDs follow (pageIndex, kept orderIndex) and dropped blocks do not consume order indices.
    expect(doc.blocks.map((block) => block.id)).toEqual([
      makeBlockId(documentId, 1, 0),
      makeBlockId(documentId, 1, 1),
      makeBlockId(documentId, 1, 2),
      makeBlockId(documentId, 1, 3),
      makeBlockId(documentId, 1, 4),
      makeBlockId(documentId, 1, 5),
      makeBlockId(documentId, 1, 6),
      makeBlockId(documentId, 1, 7),
      makeBlockId(documentId, 2, 0),
      makeBlockId(documentId, 2, 1),
      makeBlockId(documentId, 2, 2),
      makeBlockId(documentId, 2, 3),
    ]);
    expect(doc.blocks.map((block) => block.orderIndex)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3,
    ]);
    expect(doc.blocks.slice(0, 8).every((block) => block.pageIndex === 1)).toBe(true);
    expect(doc.blocks.slice(8).every((block) => block.pageIndex === 2)).toBe(true);
    expect(doc.blocks.map((block) => block.metadata.original_type)).toEqual([
      "doc_title",
      "paragraph_title",
      "text",
      "paragraph_title",
      "text",
      "table",
      "chart",
      "page_footer",
      "paragraph_title",
      "list",
      "footnote",
      "page_number",
    ]);

    expect(doc.blocks[0]?.text).toBe("Quarterly Review");
    expect(doc.blocks[0]?.bbox).toEqual([72, 60, 300, 90]);
    expect(doc.blocks[4]?.bbox).toBeNull();
    expect(doc.blocks[4]?.text).toBe("Operating margin improved by 150 basis points.");
    expect(doc.blocks[9]?.text).toBe("Shift to recurring revenue\nExpand enterprise sales");
    expect(doc.blocks[7]?.text).toBe("Confidential - internal use only");
    expect(doc.blocks[11]?.text).toBe("2");

    // Table comes from auxiliary HTML; markdown raw text is preserved from the primary content.
    const table = doc.tables[0];
    expect(doc.tables).toHaveLength(1);
    expect(table).toBeDefined();
    if (!table) throw new Error("expected table");
    expect(table.id).toBe(makeTableId(documentId, 1, 0));
    expect(table.blockId).toBe(makeBlockId(documentId, 1, 5));
    expect(table.documentId).toBe(documentId);
    expect(table.pageIndex).toBe(1);
    expect(table.bbox).toEqual([72, 340, 540, 520]);
    expect(table.caption).toBe("Financial summary");
    expect(table.footnotes).toEqual(["All figures in USD millions."]);
    expect(table.nRows).toBe(4);
    expect(table.nCols).toBe(3);
    expect(table.headerRows).toBe(2);
    expect(table.headerCols).toBe(1);
    expect(table.html).toBe(tableHtml);
    expect(table.markdown).toBe(tableBlockText(structuredContent));
    expect(table.unit).toBe("");
    expect(table.scale).toBe(1);

    expect(doc.blocks[5]?.text).toBe(
      "Metric | Values\nFY2024 | FY2025\nRevenue | 100 | 120\nMargin | N/A",
    );

    expect(doc.cells).toHaveLength(9);
    const expectedHeaderPaths: Record<string, { row: string[]; col: string[] }> = {
      "0:0": { row: [], col: [] },
      "0:1": { row: ["Metric"], col: ["FY2024"] },
      "1:1": { row: ["Metric"], col: ["Values"] },
      "1:2": { row: ["Metric"], col: ["Values"] },
      "2:0": { row: [], col: ["Metric"] },
      "2:1": { row: ["Revenue"], col: ["Values", "FY2024"] },
      "2:2": { row: ["Revenue"], col: ["Values", "FY2025"] },
      "3:0": { row: [], col: ["Metric"] },
      "3:1": { row: ["Margin"], col: ["Values", "FY2024"] },
    };
    for (const cell of doc.cells) {
      expect(cell.tableId).toBe(table.id);
      expect(cell.documentId).toBe(documentId);
      expect(cell.id).toBe(makeTableCellId(table.id, cell.rowIndex, cell.colIndex));
      const expected = expectedHeaderPaths[`${cell.rowIndex}:${cell.colIndex}`];
      expect(expected).toBeDefined();
      expect(cell.rowHeaderPath).toEqual(expected?.row);
      expect(cell.colHeaderPath).toEqual(expected?.col);
      expect(cell.normalizedText).toBe("");
      expect(cell.numberValue).toBeNull();
      expect(cell.unit).toBe("");
      expect(cell.scale).toBe(1);
    }
    const cellAt = (rowIndex: number, colIndex: number) =>
      doc.cells.find((cell) => cell.rowIndex === rowIndex && cell.colIndex === colIndex);

    expect(cellAt(0, 0)).toMatchObject({
      id: makeTableCellId(table.id, 0, 0),
      text: "Metric",
      isHeader: true,
      rowSpan: 2,
      colSpan: 1,
    });
    expect(cellAt(0, 1)).toMatchObject({
      text: "Values",
      isHeader: true,
      rowSpan: 1,
      colSpan: 2,
    });
    expect(cellAt(1, 0)).toBeUndefined();
    expect(cellAt(1, 1)).toMatchObject({ text: "FY2024", isHeader: true });
    expect(cellAt(1, 2)).toMatchObject({ text: "FY2025", isHeader: true });
    expect(cellAt(2, 0)).toMatchObject({ text: "Revenue", isHeader: true });
    expect(cellAt(2, 1)).toMatchObject({ text: "100", isHeader: false });
    expect(cellAt(2, 2)).toMatchObject({ text: "120", isHeader: false });
    expect(cellAt(3, 0)).toMatchObject({ text: "Margin", isHeader: true });
    expect(cellAt(3, 1)).toMatchObject({ text: "N/A", isHeader: false, colSpan: 2 });
    expect(cellAt(3, 2)).toBeUndefined();

    // Data URI image asset.
    const imageBlock = doc.blocks[6];
    expect(imageBlock?.text).toBe("Revenue chart");
    if (!imageBlock) throw new Error("expected image block");
    expect(imageBlock.metadata.original_type).toBe("chart");
    expect(imageBlock.metadata.figureId).toBe(makeFigureId(documentId, 1, 6));
    expect(doc.imageAssets).toHaveLength(1);
    const asset = doc.imageAssets[0];
    expect(asset).toBeDefined();
    if (!asset) throw new Error("expected image asset");
    expect(asset.blockId).toBe(imageBlock.id);
    expect(asset.name).toBe(`${imageBlock.id}.png`);
    expect(asset.mimeType).toBe("image/png");
    expect(imageBlock.metadata.image_asset).toBe(asset.name);
    const expectedPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    expect(Buffer.from(asset.data)).toEqual(expectedPng);
  });

  it("parses markdown tables with marked.lexer and uses table captions/footnotes fields", () => {
    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: "table",
              bbox: [1, 2, 3, 4],
              content: tableMarkdown,
              table_caption: ["Markdown caption"],
              table_footnote: ["Note 1", "Note 2"],
            },
            { type: "table", content: "not a table at all" },
          ],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload, { filename: "report.pdf" }));

    expect(doc.title).toBe("report");
    expect(doc.metadata).toEqual({});
    expect(doc.pages).toEqual([{ documentId, pageIndex: 1, width: null, height: null }]);
    expect(doc.tables).toHaveLength(1);

    const table = doc.tables[0];
    if (!table) throw new Error("expected table");
    expect(table.id).toBe(makeTableId(documentId, 1, 0));
    expect(table.caption).toBe("Markdown caption");
    expect(table.footnotes).toEqual(["Note 1", "Note 2"]);
    expect(table.nRows).toBe(3);
    expect(table.nCols).toBe(3);
    expect(table.headerRows).toBe(1);
    expect(table.headerCols).toBe(0);
    expect(table.html).toBe("");
    expect(table.markdown).toBe(tableMarkdown);

    expect(doc.cells).toHaveLength(9);
    expect(
      doc.cells.filter((cell) => cell.rowIndex === 0).map((cell) => [cell.colIndex, cell.text]),
    ).toEqual([
      [0, "Metric"],
      [1, "FY2024"],
      [2, "FY2025"],
    ]);
    expect(doc.cells.filter((cell) => cell.rowIndex === 0).every((cell) => cell.isHeader)).toBe(
      true,
    );
    expect(
      doc.cells
        .filter((cell) => cell.rowIndex > 0)
        .every((cell) => !cell.isHeader && cell.rowSpan === 1 && cell.colSpan === 1),
    ).toBe(true);

    const tableBlocks = doc.blocks.filter((block) => block.type === "table");
    expect(tableBlocks).toHaveLength(2);
    expect(tableBlocks[0]?.text).toBe(
      "Metric | FY2024 | FY2025\nRevenue | 100 | 120\nMargin | 25 | 30",
    );
    expect(tableBlocks[1]?.text).toBe("not a table at all");
  });

  it("extracts HTML tables from auxiliary/raw captions and direct HTML content", () => {
    const aux = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: "table",
              html: "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
              caption: "Aux caption",
              footnote: ["Aux note"],
            },
          ],
        },
      ],
    };
    const doc = normalizeParsed(
      baseInput(
        {
          pages: [
            {
              page_idx: 0,
              blocks: [
                { type: "table", content: "" },
                {
                  type: "table",
                  content:
                    "<table><tr><th>X</th><th>Y</th></tr><tr><td>3</td><td>4</td></tr></table>",
                },
              ],
            },
          ],
        },
        { auxiliaryPayload: aux },
      ),
    );

    expect(doc.tables).toHaveLength(2);
    const auxTable = doc.tables[0];
    if (!auxTable) throw new Error("expected aux table");
    expect(auxTable.id).toBe(makeTableId(documentId, 1, 0));
    expect(auxTable.caption).toBe("Aux caption");
    expect(auxTable.footnotes).toEqual(["Aux note"]);
    expect(auxTable.html).toContain("<th>A</th>");
    expect(auxTable.markdown).toBe("");
    expect(auxTable.nRows).toBe(2);
    expect(auxTable.nCols).toBe(2);
    expect(auxTable.headerRows).toBe(1);
    expect(doc.blocks[0]?.text).toBe("A | B\n1 | 2");

    const inlineHtmlTable = doc.tables[1];
    if (!inlineHtmlTable) throw new Error("expected inline html table");
    expect(inlineHtmlTable.id).toBe(makeTableId(documentId, 1, 1));
    expect(inlineHtmlTable.caption).toBe("");
    expect(inlineHtmlTable.footnotes).toEqual([]);
    expect(inlineHtmlTable.html).toContain("<th>X</th>");
    expect(inlineHtmlTable.markdown).toBe("");
    expect(inlineHtmlTable.nRows).toBe(2);
    expect(inlineHtmlTable.nCols).toBe(2);
    expect(inlineHtmlTable.headerRows).toBe(1);
    expect(doc.blocks[1]?.text).toBe("X | Y\n3 | 4");
  });
});
