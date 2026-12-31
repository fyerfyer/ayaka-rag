import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROJECTION_CONFIG } from "../../src/config/index.js";
import { buildTableProjectionChunks } from "../../src/indexing/table-projections.js";
import {
  NORMALIZER_VERSION,
  type NormalizeParsedInput,
  normalizeParsed,
} from "../../src/ingestion/normalizer/index.js";
import {
  computeTableCellHeaderPaths,
  extractHtmlTableCaption,
  parseHtmlTable,
  parseMarkdownTable,
} from "../../src/ingestion/tables/index.js";
import { makeBlockId, makeFigureId, makeTableCellId, makeTableId } from "../../src/models.js";

const fixtureUrl = (name: string) => new URL(`../fixtures/${name}`, import.meta.url);

const structuredContent = JSON.parse(
  readFileSync(fixtureUrl("mineru-structured-content.json"), "utf8"),
) as Record<string, unknown>;
const tableHtml = readFileSync(fixtureUrl("table-html.html"), "utf8");
const tableMarkdown = readFileSync(fixtureUrl("table-markdown.md"), "utf8");

const documentId = "doc-0123456789abcdef";

function baseInput(
  payload: Record<string, unknown>,
  extra: Partial<NormalizeParsedInput> = {},
): NormalizeParsedInput {
  return {
    payload,
    documentId,
    sourcePath: "/tmp/sample.pdf",
    sourceHash: "a".repeat(64),
    filename: "sample.pdf",
    ...extra,
  };
}

function tableBlockText(payload: Record<string, unknown>): string {
  const pages = payload.pages as Array<{ blocks: Array<Record<string, unknown>> }>;
  const tableBlock = pages[0]?.blocks.find((block) => block.type === "table");
  return typeof tableBlock?.content === "string" ? tableBlock.content : "";
}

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

  it("maps block types, extracts text shapes, updates the section stack, and keeps unknown types", () => {
    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            { type: "doc_title", content: "Doc", bbox: [0, 0, 1, 1] },
            { type: "paragraph_title", level: 3, content: "Deep" },
            { type: "paragraph_title", level: 2, content: "Mid" },
            { type: "paragraph_title", content: "Sub" },
            { type: "text", content: "Body" },
            { type: "custom_widget", content: "Unknown" },
            {
              type: "text",
              content: [
                { content: "A" },
                { hyperlink: { content: "Link" } },
                { hyperlink: { url: "https://example.com" } },
              ],
            },
            { type: "list_item", content: 42 },
            { type: "doc_title", content: "Next" },
            { type: "paragraph_title", content: "" },
            { type: "text", content: "   " },
            { type: "formula", content: "E = mc^2" },
            { type: "equation", content: "a + b" },
            { type: "interline_equation", content: "x^2" },
            { type: "image", content: "", captions: [{ content: "Figure caption" }] },
            { type: "figure", content: "desc", image_caption: ["cap"] },
            { type: "aside_text", content: "Aside" },
            { type: "page_header", content: "Header" },
            { type: "page_footer", content: "Footer" },
            { type: "page_number", content: "7" },
            { type: "footnote", content: "Note" },
            { type: "code", content: "const x = 1;" },
            { type: "text", content: { content: "0" }, bbox: ["bad", 1, 2, 3] },
            { type: "text", content: 0, bbox: [1, 2, 3] },
          ],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload));

    expect(doc.title).toBe("Doc");
    expect(doc.blocks.map((block) => block.type)).toEqual([
      "title",
      "heading",
      "heading",
      "heading",
      "text",
      "custom_widget",
      "text",
      "list",
      "title",
      "formula",
      "formula",
      "formula",
      "image",
      "image",
      "aside",
      "aside",
      "aside",
      "page_number",
      "footnote",
      "code",
      "text",
      "text",
    ]);

    const paths = doc.blocks.map((block) => block.sectionPath);
    expect(paths[0]).toEqual(["Doc"]);
    expect(paths[1]).toEqual(["Doc", "Deep"]);
    expect(paths[2]).toEqual(["Doc", "Mid"]);
    expect(paths[3]).toEqual(["Doc", "Sub"]);
    expect(paths[4]).toEqual(["Doc", "Sub"]);
    expect(paths[5]).toEqual(["Doc", "Sub"]);
    expect(paths[8]).toEqual(["Next"]);
    expect(paths[9]).toEqual(["Next"]);

    expect(doc.blocks[5]?.metadata.original_type).toBe("custom_widget");
    expect(doc.blocks[6]?.text).toBe("A\nLink\nhttps://example.com");
    expect(doc.blocks[7]?.text).toBe("42");
    expect(doc.blocks[8]?.level).toBe(1);
    expect(doc.blocks[12]?.text).toBe("Figure caption");
    expect(doc.blocks[12]?.metadata.figureId).toBe(makeFigureId(documentId, 1, 12));
    expect(doc.blocks[13]?.text).toBe("desc\ncap");
    expect(doc.blocks[13]?.metadata.original_type).toBe("figure");
    expect(doc.blocks[13]?.metadata.figureId).toBe(makeFigureId(documentId, 1, 13));
    expect(doc.blocks[17]?.text).toBe("7");
    expect(doc.blocks[20]?.text).toBe("0");
    expect(doc.blocks[20]?.bbox).toBeNull();
    expect(doc.blocks[21]?.text).toBe("0");
    expect(doc.blocks[21]?.bbox).toBeNull();
    expect(doc.blocks[0]?.bbox).toEqual([0, 0, 1, 1]);
  });

  it("falls back to the filename stem for missing, empty, or generic titles", () => {
    const withTitle = (content: string) => ({
      pages: [{ page_idx: 0, blocks: [{ type: "doc_title", content }] }],
    });

    expect(
      normalizeParsed(
        baseInput(withTitle("Table of Contents"), {
          filename: "report.final.pdf",
          genericTitlePrefixes: ["table of contents"],
        }),
      ).title,
    ).toBe("report.final");

    expect(
      normalizeParsed(
        baseInput(withTitle("TABLE OF CONTENTS 2025"), {
          filename: "annual.pdf",
          genericTitlePrefixes: ["table of contents"],
        }),
      ).title,
    ).toBe("annual");

    expect(
      normalizeParsed(
        baseInput(withTitle("Specific Title"), {
          filename: "annual.pdf",
          genericTitlePrefixes: ["table of contents"],
        }),
      ).title,
    ).toBe("Specific Title");

    expect(
      normalizeParsed(
        baseInput(
          { pages: [{ page_idx: 0, blocks: [{ type: "text", content: "x" }] }] },
          {
            filename: "notes",
          },
        ),
      ).title,
    ).toBe("notes");

    // Empty title blocks are skipped; the next concrete title is used.
    expect(
      normalizeParsed(
        baseInput(
          {
            pages: [
              {
                page_idx: 0,
                blocks: [
                  { type: "doc_title", content: "" },
                  { type: "doc_title", content: "Later Title" },
                ],
              },
            ],
          },
          { filename: "fallback.pdf" },
        ),
      ).title,
    ).toBe("Later Title");
  });

  it("skips generic and repeated-header titles and keeps them out of section paths", () => {
    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            { type: "page_header", content: "ACME Confidential" },
            { type: "doc_title", content: "ACME Confidential" },
            { type: "doc_title", content: "YD/T 908-2020 光缆型号命名方法" },
            { type: "text", content: "Body text" },
          ],
        },
        {
          page_idx: 1,
          blocks: [{ type: "page_header", content: "ACME Confidential" }],
        },
      ],
    };
    const doc = normalizeParsed(
      baseInput(payload, {
        filename: "scan.pdf",
        genericTitlePrefixes: ["中华人民共和国"],
      }),
    );
    expect(doc.title).toBe("YD/T 908-2020 光缆型号命名方法");
    const body = doc.blocks.find((block) => block.text === "Body text");
    expect(body?.sectionPath).toEqual(["YD/T 908-2020 光缆型号命名方法"]);

    const prefixed = normalizeParsed(
      baseInput(
        {
          pages: [
            {
              page_idx: 0,
              blocks: [
                { type: "doc_title", content: "中华人民共和国通信行业标准" },
                { type: "doc_title", content: "YD/T 1258.3-2009 室内光缆" },
              ],
            },
          ],
        },
        { filename: "scan.pdf", genericTitlePrefixes: ["中华人民共和国"] },
      ),
    );
    expect(prefixed.title).toBe("YD/T 1258.3-2009 室内光缆");

    const combined = normalizeParsed(
      baseInput(
        {
          pages: [
            {
              page_idx: 0,
              blocks: [
                { type: "doc_title", content: "中华人民共和国通信行业标准" },
                { type: "doc_title", content: "YD/T 908-2020" },
                { type: "doc_title", content: "光缆型号命名方法" },
              ],
            },
          ],
        },
        { filename: "scan.pdf", genericTitlePrefixes: ["中华人民共和国"] },
      ),
    );
    expect(combined.title).toBe("YD/T 908-2020 光缆型号命名方法");

    for (const candidates of [
      ["Installation Guide", "Part 1"],
      ["Annual Report", "Appendix A1"],
      ["Section 2", "Table 1"],
    ]) {
      const doc = normalizeParsed(
        baseInput(
          {
            pages: [
              {
                page_idx: 0,
                blocks: candidates.map((content) => ({ type: "doc_title", content })),
              },
            ],
          },
          { filename: "fallback.pdf" },
        ),
      );
      expect(doc.title).toBe(candidates[0]);
    }
  });

  it("infers headers for all-td HTML tables (first row, first column, merged headers)", () => {
    const simple = parseHtmlTable(
      `<table>
        <tr><td>Name</td><td>Value</td><td>Unit</td></tr>
        <tr><td>Alpha</td><td>10</td><td>mm</td></tr>
        <tr><td>Beta</td><td>20</td><td>mm</td></tr>
      </table>`,
    );
    expect(simple?.headerRows).toBe(1);
    expect(simple?.headerCols).toBe(1);

    const merged = parseHtmlTable(
      `<table>
        <tr><td rowspan="2">Metric</td><td colspan="2">Values</td></tr>
        <tr><td>FY2024</td><td>FY2025</td></tr>
        <tr><td>Revenue</td><td>100</td><td>120</td></tr>
      </table>`,
    );
    expect(merged?.headerRows).toBe(2);
    expect(merged?.headerCols).toBe(1);

    const numericFirst = parseHtmlTable(
      `<table>
        <tr><td>1990</td><td>2000</td><td>2010</td></tr>
        <tr><td>10</td><td>20</td><td>30</td></tr>
        <tr><td>11</td><td>21</td><td>31</td></tr>
      </table>`,
    );
    expect(numericFirst?.headerRows).toBe(0);
    expect(numericFirst?.headerCols).toBe(0);

    const cjkUnitFirst = parseHtmlTable(
      `<table>
        <tr><td>2020年</td><td>2021年</td></tr>
        <tr><td>10万元</td><td>20万元</td></tr>
        <tr><td>30万元</td><td>40万元</td></tr>
      </table>`,
    );
    expect(cjkUnitFirst?.headerRows).toBe(0);
    expect(cjkUnitFirst?.headerCols).toBe(0);

    const yearGrouped = parseHtmlTable(
      `<table>
        <tr><td colspan="2">2024</td><td colspan="2">2025</td></tr>
        <tr><td>Q1</td><td>Q2</td><td>Q1</td><td>Q2</td></tr>
        <tr><td>10</td><td>20</td><td>30</td><td>40</td></tr>
      </table>`,
    );
    expect(yearGrouped?.headerRows).toBe(2);
    expect(yearGrouped?.headerCols).toBe(0);

    const mixedYearHeader = parseHtmlTable(
      `<table>
        <tr><td>Item</td><td>2024</td><td>2025</td></tr>
        <tr><td>Alpha</td><td>10</td><td>20</td></tr>
        <tr><td>Beta</td><td>30</td><td>40</td></tr>
      </table>`,
    );
    expect(mixedYearHeader?.headerRows).toBe(1);
    expect(mixedYearHeader?.headerCols).toBe(1);

    const spanDataRows = parseHtmlTable(
      `<table>
        <tr><td rowspan="2">Group</td><td colspan="2">Metric</td></tr>
        <tr><td>Alpha</td><td>Beta</td></tr>
        <tr><td rowspan="2">1</td><td>10.0</td><td>12.0</td></tr>
        <tr><td>20.0</td><td>24.0</td></tr>
      </table>`,
    );
    expect(spanDataRows?.headerRows).toBe(2);

    const theadCells = parseHtmlTable(
      `<table>
        <thead><tr><td>Name</td><td>Value</td></tr></thead>
        <tbody><tr><td>Alpha</td><td>10</td></tr></tbody>
      </table>`,
    );
    expect(theadCells?.headerRows).toBe(1);
    expect(theadCells?.headerCols).toBe(0);

    const normalized = normalizeParsed(
      baseInput({
        pages: [
          {
            page_idx: 0,
            blocks: [
              {
                type: "table",
                content:
                  "<table><tr><td>Name</td><td>Value</td></tr><tr><td>Alpha</td><td>10</td></tr></table>",
              },
            ],
          },
        ],
      }),
    );
    const alpha = normalized.cells.find((cell) => cell.text === "Alpha");
    const value = normalized.cells.find((cell) => cell.text === "10");
    expect(alpha?.isHeader).toBe(true);
    expect(alpha?.rowHeaderPath).toEqual([]);
    expect(value?.colHeaderPath).toEqual(["Value"]);
    expect(value?.rowHeaderPath).toEqual(["Alpha"]);
  });

  it("extends partial explicit headers with a sub-header row and combines paths", () => {
    const grid = parseHtmlTable(`<table>
      <thead>
        <tr>
          <th></th><th>Group A</th><th></th><th>Group B</th><th></th>
          <th>Group C</th><th>Group D</th><th></th><th></th><th></th><th></th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>ID</td><td>Metric</td><td>Description</td><td>Score</td><td>Notes</td>
          <td>Value</td><td>1</td><td>2</td><td>3</td><td>4</td><td>5</td>
        </tr>
        <tr>
          <td>1</td><td>+2</td><td>Alpha</td><td>2</td><td>3</td><td>4</td>
          <td>2</td><td>—</td><td>—</td><td>—</td><td>—</td>
        </tr>
        <tr>
          <td>2</td><td>+2</td><td>Beta</td><td>2</td><td>3</td><td>5</td>
          <td>3</td><td>—</td><td>—</td><td>—</td><td>—</td>
        </tr>
      </tbody>
    </table>`);
    if (grid === null) throw new Error("expected table");
    expect(grid.headerRows).toBe(2);
    expect(grid.headerCols).toBe(0);
    const paths = computeTableCellHeaderPaths(grid);
    const dataLevel = paths.find((path) => path.rowIndex === 2 && path.colIndex === 0);
    const dataBonus = paths.find((path) => path.rowIndex === 2 && path.colIndex === 1);
    const dataFeatures = paths.find((path) => path.rowIndex === 2 && path.colIndex === 2);
    const dataSlot1 = paths.find((path) => path.rowIndex === 2 && path.colIndex === 6);
    const dataSlot2 = paths.find((path) => path.rowIndex === 2 && path.colIndex === 7);
    expect(dataLevel?.colHeaderPath).toEqual(["ID"]);
    expect(dataBonus?.colHeaderPath).toEqual(["Group A", "Metric"]);
    expect(dataFeatures?.colHeaderPath).toEqual(["Description"]);
    expect(dataSlot1?.colHeaderPath).toEqual(["Group D", "1"]);
    expect(dataSlot2?.colHeaderPath).toEqual(["2"]);

    const multiRowWithEmptySubheader = parseHtmlTable(`<table>
      <thead>
        <tr><th>Pace</th><th>Distance Traveled Per ...</th><th></th><th></th></tr>
      </thead>
      <tbody>
        <tr><td></td><td>Minute</td><td>Hour</td><td>Day</td></tr>
        <tr><td>Fast</td><td>400 feet</td><td>4 miles</td><td>30 miles</td></tr>
        <tr><td>Normal</td><td>300 feet</td><td>3 miles</td><td>24 miles</td></tr>
      </tbody>
    </table>`);
    if (multiRowWithEmptySubheader === null) throw new Error("expected table");
    expect(multiRowWithEmptySubheader.headerRows).toBe(2);
    const pacePaths = computeTableCellHeaderPaths(multiRowWithEmptySubheader);
    expect(
      pacePaths.find((path) => path.rowIndex === 2 && path.colIndex === 0)?.colHeaderPath,
    ).toEqual(["Pace"]);
    expect(
      pacePaths.find((path) => path.rowIndex === 2 && path.colIndex === 1)?.colHeaderPath,
    ).toEqual(["Distance Traveled Per ...", "Minute"]);
    expect(
      pacePaths.find((path) => path.rowIndex === 2 && path.colIndex === 2)?.colHeaderPath,
    ).toEqual(["Hour"]);
  });

  it("handles empty explicit headers and sparse title rows without phantom headers", () => {
    const allEmpty = parseHtmlTable(`<table>
      <thead><tr><th></th><th></th></tr></thead>
      <tbody>
        <tr><td>Burning</td><td>Falling</td></tr>
        <tr><td>Dehydration</td><td>Malnutrition</td></tr>
        <tr><td></td><td>Suffocation</td></tr>
      </tbody>
    </table>`);
    if (allEmpty === null) throw new Error("expected table");
    expect(allEmpty.headerRows).toBe(0);
    expect(allEmpty.headerCols).toBe(0);
    expect(allEmpty.cells.filter((cell) => cell.text === "").every((cell) => !cell.isHeader)).toBe(
      true,
    );

    const keyValue = parseHtmlTable(`<table>
      <thead><tr><th></th><th></th></tr></thead>
      <tbody>
        <tr><td>Primary Field</td><td>Option A or Option B</td></tr>
        <tr><td>Range Limit</td><td>D10 per item level</td></tr>
        <tr><td>Access Rules</td><td>Choose 2: Alpha, Beta, Gamma, Delta, Epsilon, Zeta, Eta, Theta, Iota, or Kappa</td></tr>
      </tbody>
    </table>`);
    if (keyValue === null) throw new Error("expected table");
    expect(keyValue.headerRows).toBe(0);
    expect(keyValue.headerCols).toBe(1);

    const sparseTitle = parseHtmlTable(`<table>
      <thead><tr><th>Core Settings</th><th></th></tr></thead>
      <tbody>
        <tr><td><strong>Primary Field</strong></td><td>Default</td></tr>
        <tr><td><strong>Range Limit</strong></td><td>D8 per item level</td></tr>
        <tr><td><strong>Access Rules</strong></td><td>Level and Role</td></tr>
        <tr><td><strong>Advanced Options</strong></td><td>Choose 2: Alpha, Beta, Gamma, Delta, or Epsilon</td></tr>
      </tbody>
    </table>`);
    if (sparseTitle === null) throw new Error("expected table");
    expect(sparseTitle.headerRows).toBe(1);
    expect(sparseTitle.headerCols).toBe(1);
    expect(
      sparseTitle.cells.find((cell) => cell.rowIndex === 1 && cell.colIndex === 0)?.isHeader,
    ).toBe(true);
  });

  it("does not promote the first data row for an empty header corner with a row header", () => {
    const rows = [
      ["Alpha", "10"],
      ["Beta", "20"],
      ["FY2024", "100"],
    ];
    const explicit = parseHtmlTable(`<table>
      <thead><tr><th></th><th>Score</th></tr></thead>
      <tbody>${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}</tbody>
    </table>`);
    const allTd = parseHtmlTable(`<table>
      <tr><td></td><td>Score</td></tr>
      ${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}
    </table>`);
    const markdown = parseMarkdownTable(
      `| | Score |\n| --- | --- |\n${rows.map(([name, value]) => `| ${name} | ${value} |`).join("\n")}\n`,
    );
    for (const grid of [explicit, allTd, markdown]) {
      if (grid === null) throw new Error("expected table");
      expect(grid.headerRows).toBe(1);
      expect(grid.headerCols).toBe(1);
      const paths = computeTableCellHeaderPaths(grid);
      const firstDataLabel = paths.find((path) => path.rowIndex === 1 && path.colIndex === 0);
      const firstDataValue = paths.find((path) => path.rowIndex === 1 && path.colIndex === 1);
      expect(firstDataLabel?.isHeader).toBe(true);
      expect(firstDataValue?.isHeader).toBe(false);
      expect(firstDataValue?.colHeaderPath).toEqual(["Score"]);
      expect(firstDataValue?.rowHeaderPath).toEqual(["Alpha"]);
    }
  });

  it("does not promote key-value numeric rows under a sparse single-title header", () => {
    const rows = [
      ["HP", "10"],
      ["AC", "15"],
      ["Speed", "30"],
    ];
    const explicit = parseHtmlTable(`<table>
      <thead><tr><th>Combat Stats</th><th></th></tr></thead>
      <tbody>${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}</tbody>
    </table>`);
    const allTd = parseHtmlTable(`<table>
      <tr><td>Combat Stats</td><td></td></tr>
      ${rows.map(([name, value]) => `<tr><td>${name}</td><td>${value}</td></tr>`).join("")}
    </table>`);
    const markdown = parseMarkdownTable(
      `| Combat Stats | |\n| --- | --- |\n${rows.map(([name, value]) => `| ${name} | ${value} |`).join("\n")}\n`,
    );
    for (const grid of [explicit, allTd, markdown]) {
      if (grid === null) throw new Error("expected table");
      expect(grid.headerRows).toBe(1);
      expect(grid.headerCols).toBe(1);
      const paths = computeTableCellHeaderPaths(grid);
      const firstDataLabel = paths.find((path) => path.rowIndex === 1 && path.colIndex === 0);
      const firstDataValue = paths.find((path) => path.rowIndex === 1 && path.colIndex === 1);
      expect(firstDataLabel?.isHeader).toBe(true);
      expect(firstDataValue?.isHeader).toBe(false);
      expect(firstDataValue?.rowHeaderPath).toEqual(["HP"]);
    }

    const labelFirst = parseHtmlTable(`<table>
      <thead><tr><th>Traits</th><th></th></tr></thead>
      <tbody>
        <tr><td>Primary Field</td><td>Default</td></tr>
        <tr><td>Count</td><td>15</td></tr>
        <tr><td>Limit</td><td>20</td></tr>
      </tbody>
    </table>`);
    if (labelFirst === null) throw new Error("expected table");
    expect(labelFirst.headerRows).toBe(1);
    expect(labelFirst.headerCols).toBe(1);
    expect(
      labelFirst.cells.find((cell) => cell.rowIndex === 1 && cell.colIndex === 1)?.isHeader,
    ).toBe(false);

    const threeColumnSparse = parseHtmlTable(`<table>
      <thead><tr><th>Combat Stats</th><th></th><th></th></tr></thead>
      <tbody>
        <tr><td>HP</td><td>10</td><td>5</td></tr>
        <tr><td>AC</td><td>15</td><td>2</td></tr>
        <tr><td>Speed</td><td>30</td><td>6</td></tr>
      </tbody>
    </table>`);
    if (threeColumnSparse === null) throw new Error("expected table");
    expect(threeColumnSparse.headerRows).toBe(1);
    expect(threeColumnSparse.headerCols).toBe(1);
    expect(
      threeColumnSparse.cells.find((cell) => cell.rowIndex === 1 && cell.colIndex === 1)?.isHeader,
    ).toBe(false);
  });

  it("extracts HTML table captions and merges them with structured captions", () => {
    expect(
      extractHtmlTableCaption(
        "<table><caption>  Quarterly   results </caption><tr><td>x</td></tr></table>",
      ),
    ).toBe("Quarterly results");
    expect(extractHtmlTableCaption("<table><tr><td>x</td></tr></table>")).toBe("");

    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: "table",
              table_caption: ["Structured caption"],
              content:
                "<table><caption>HTML caption</caption><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>",
            },
            {
              type: "table",
              content:
                "<table><caption>Only HTML caption</caption><tr><th>X</th><th>Y</th></tr><tr><td>3</td><td>4</td></tr></table>",
            },
            {
              type: "table",
              table_caption: ["Same caption"],
              content:
                "<table><caption>Same caption</caption><tr><th>P</th><th>Q</th></tr><tr><td>5</td><td>6</td></tr></table>",
            },
          ],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload));
    expect(doc.tables).toHaveLength(3);
    expect(doc.tables[0]?.caption).toBe("Structured caption\nHTML caption");
    expect(doc.tables[1]?.caption).toBe("Only HTML caption");
    expect(doc.tables[2]?.caption).toBe("Same caption");
  });

  it("decodes image assets from data URIs and image_base64 while ignoring invalid images", () => {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const webpBytes = Buffer.from("RIFF\x00\x00\x00\x00WEBP", "latin1");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
    const rawBytes = Buffer.from([1, 2, 3, 4, 5]);

    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: "image",
              captions: [{ content: "JPG" }],
              image_source: `data:image/jpg;base64,${jpegBytes.toString("base64")}`,
            },
            {
              type: "image",
              captions: [{ content: "WEBP" }],
              image_base64: `data:image/webp;base64,${webpBytes.toString("base64")}`,
            },
            {
              type: "image",
              image_source: `data:image/png;base64,${pngBytes.toString("base64")}`,
            },
            {
              type: "image",
              captions: [{ content: "RAW" }],
              image_source: "images/chart.png",
              image_base64: rawBytes.toString("base64"),
            },
            {
              type: "image",
              captions: [{ content: "Bad mime" }],
              image_source: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
            },
            {
              type: "image",
              captions: [{ content: "Bad base64" }],
              image_source: "data:image/png;base64,!!!not-base64!!!",
            },
            {
              type: "image",
              captions: [{ content: "Empty base64" }],
              image_base64: "",
            },
            {
              type: "image",
              captions: [{ content: "Path only" }],
              image_source: "images/chart.png",
            },
            { type: "image", image_source: "images/chart.png" },
            { type: "image", image_base64: "%%%%" },
          ],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload));

    expect(doc.imageAssets).toHaveLength(4);
    const byCaption = (caption: string) =>
      doc.blocks.find((block) => block.text === caption && block.type === "image");
    const assetFor = (blockId: string) =>
      doc.imageAssets.find((asset) => asset.blockId === blockId);

    const jpgBlock = byCaption("JPG");
    const webpBlock = byCaption("WEBP");
    const rawBlock = byCaption("RAW");
    const noCaptionBlock = doc.blocks.find((block) => block.type === "image" && block.text === "");
    if (!jpgBlock || !webpBlock || !rawBlock || !noCaptionBlock) {
      throw new Error("expected image blocks");
    }

    const jpgAsset = assetFor(jpgBlock.id);
    expect(jpgAsset).toMatchObject({ name: `${jpgBlock.id}.jpg`, mimeType: "image/jpeg" });
    expect(Buffer.from(jpgAsset?.data ?? [])).toEqual(jpegBytes);
    expect(jpgBlock.metadata.image_asset).toBe(`${jpgBlock.id}.jpg`);

    const webpAsset = assetFor(webpBlock.id);
    expect(webpAsset).toMatchObject({ name: `${webpBlock.id}.webp`, mimeType: "image/webp" });
    expect(Buffer.from(webpAsset?.data ?? [])).toEqual(webpBytes);

    const pngAsset = assetFor(noCaptionBlock.id);
    expect(pngAsset).toMatchObject({ name: `${noCaptionBlock.id}.png`, mimeType: "image/png" });
    expect(Buffer.from(pngAsset?.data ?? [])).toEqual(pngBytes);
    expect(noCaptionBlock.metadata.image_asset).toBe(`${noCaptionBlock.id}.png`);

    const rawAsset = assetFor(rawBlock.id);
    expect(rawAsset).toMatchObject({ name: `${rawBlock.id}.png`, mimeType: "image/png" });
    expect(Buffer.from(rawAsset?.data ?? [])).toEqual(rawBytes);

    const badMimeBlock = byCaption("Bad mime");
    const badBase64Block = byCaption("Bad base64");
    const emptyBase64Block = byCaption("Empty base64");
    const pathOnlyBlock = byCaption("Path only");
    expect(badMimeBlock?.metadata.image_asset).toBeUndefined();
    expect(badBase64Block?.metadata.image_asset).toBeUndefined();
    expect(emptyBase64Block?.metadata.image_asset).toBeUndefined();
    expect(pathOnlyBlock?.metadata.image_asset).toBeUndefined();
    expect(doc.blocks).toHaveLength(8);
  });

  it("decodes BMP images from data URIs, source paths, and BM magic bytes while ignoring unknown formats", () => {
    const bmpBytes = Buffer.from([0x42, 0x4d, 0x36, 0x00, 0x00, 0x00, 0x01, 0x02]);
    const magicOnlyBytes = Buffer.from([0x42, 0x4d, 0x99, 0x88]);
    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: "image",
              captions: [{ content: "BMP URI" }],
              image_source: `data:image/bmp;base64,${bmpBytes.toString("base64")}`,
            },
            {
              type: "image",
              captions: [{ content: "BMP alias URI" }],
              image_source: `data:image/x-ms-bmp;base64,${bmpBytes.toString("base64")}`,
            },
            {
              type: "image",
              captions: [{ content: "BMP source" }],
              image_source: "images/chart.BMP?v=1",
              image_base64: bmpBytes.toString("base64"),
            },
            {
              type: "image",
              captions: [{ content: "BMP magic" }],
              image_base64: magicOnlyBytes.toString("base64"),
            },
            {
              type: "image",
              captions: [{ content: "GIF ignored" }],
              image_source: "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
            },
            {
              type: "image",
              captions: [{ content: "Bad BMP base64" }],
              image_source: "data:image/bmp;base64,!!!not-base64!!!",
            },
            {
              type: "image",
              captions: [{ content: "Empty BMP base64" }],
              image_source: "data:image/bmp;base64,",
            },
          ],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload));
    expect(doc.imageAssets).toHaveLength(4);
    const blockByCaption = (caption: string) => {
      const block = doc.blocks.find((item) => item.text === caption && item.type === "image");
      if (!block) throw new Error(`expected image block ${caption}`);
      return block;
    };
    const expected = [
      ["BMP URI", bmpBytes],
      ["BMP alias URI", bmpBytes],
      ["BMP source", bmpBytes],
      ["BMP magic", magicOnlyBytes],
    ] as const;
    for (const [caption, bytes] of expected) {
      const block = blockByCaption(caption);
      const asset = doc.imageAssets.find((item) => item.blockId === block.id);
      expect(asset, caption).toMatchObject({
        name: `${block.id}.bmp`,
        mimeType: "image/bmp",
      });
      expect(Buffer.from(asset?.data ?? [])).toEqual(bytes);
      expect(block.metadata.image_asset).toBe(`${block.id}.bmp`);
    }
    for (const caption of ["GIF ignored", "Bad BMP base64", "Empty BMP base64"]) {
      expect(blockByCaption(caption).metadata.image_asset).toBeUndefined();
    }
  });

  it("keeps raw table cell text and placeholder numeric fields without cleaning", () => {
    const html = `<table>
      <tr><th>Metric</th><th>Value</th><th>Change</th></tr>
      <tr><td>Revenue</td><td>$1,000</td><td>25%</td></tr>
      <tr><td>Margin</td><td>(2.5)</td><td>1.2M</td></tr>
      <tr><td>Note</td><td>N/A</td><td></td></tr>
    </table>`;
    const payload = {
      pages: [
        {
          page_idx: 0,
          blocks: [{ type: "table", content: "", table_caption: ["Raw values"], html }],
        },
      ],
    };
    const doc = normalizeParsed(baseInput(payload));
    expect(doc.tables).toHaveLength(1);
    expect(doc.tables[0]?.unit).toBe("");
    expect(doc.tables[0]?.scale).toBe(1);
    const rawTexts = doc.cells.map((cell) => cell.text);
    for (const raw of ["$1,000", "25%", "(2.5)", "N/A", "1.2M"]) {
      expect(rawTexts).toContain(raw);
    }
    for (const cell of doc.cells) {
      expect(cell.normalizedText).toBe("");
      expect(cell.numberValue).toBeNull();
      expect(cell.unit).toBe("");
      expect(cell.scale).toBe(1);
    }
    const revenueHeader = doc.cells.find((cell) => cell.text === "Revenue");
    expect(revenueHeader?.isHeader).toBe(false);
    const thousandCell = doc.cells.find((cell) => cell.text === "$1,000");
    expect(thousandCell?.isHeader).toBe(false);
    expect(thousandCell?.rowHeaderPath).toEqual([]);
    expect(thousandCell?.colHeaderPath).toEqual(["Value"]);
  });

  it("requires non-empty pages and exposes direct table parsers", () => {
    expect(() => normalizeParsed(baseInput({ pages: [] }))).toThrow(/pages/);
    expect(() => normalizeParsed(baseInput({}))).toThrow(/pages/);

    const grid = parseHtmlTable(tableHtml);
    expect(grid?.nRows).toBe(4);
    expect(grid?.nCols).toBe(3);
    expect(grid?.headerRows).toBe(2);
    expect(grid?.headerCols).toBe(1);
    expect(parseHtmlTable("<div>no table</div>")).toBeNull();
    expect(parseMarkdownTable("| A | B |\n| - | - |\n| 1 | 2 |\n")?.nRows).toBe(2);
    expect(parseMarkdownTable("plain text")).toBeNull();
  });

  it("keeps header paths when data cell text equals its header label", () => {
    const doc = normalizeParsed(
      baseInput({
        pages: [
          {
            page_idx: 0,
            blocks: [
              {
                type: "table",
                content:
                  "<table><thead><tr><td>Level</td><td>1</td><td>2</td><td>3</td></tr></thead><tbody><tr><td>3</td><td>1</td><td>2</td><td>3</td></tr></tbody></table>",
              },
            ],
          },
        ],
      }),
    );
    expect(doc.tables).toHaveLength(1);
    const table = doc.tables[0];
    if (table === undefined) throw new Error("expected table");
    expect(table.headerRows).toBe(1);
    const target = doc.cells.find((cell) => cell.rowIndex === 1 && cell.colIndex === 3);
    expect(target?.text).toBe("3");
    expect(target?.colHeaderPath).toEqual(["3"]);
    expect(target?.rowHeaderPath).toEqual([]);

    const drafts = buildTableProjectionChunks({
      documentTitle: doc.title,
      blocks: doc.blocks,
      tables: doc.tables,
      cells: doc.cells,
      config: PROJECTION_CONFIG.table,
    });
    const row = drafts.find((draft) => draft.chunkType === "table_row");
    expect(row?.text).toContain("3: 3");
    expect(row?.text).not.toContain("col3:");
  });

  it("dedupes identical ancestor header labels while keeping distinct header cells", () => {
    const grid = parseHtmlTable(
      `<table>
        <thead>
          <tr><td>Group</td><td>Value</td></tr>
          <tr><td>Group</td><td>Value</td></tr>
        </thead>
        <tbody><tr><td>x</td><td>y</td></tr></tbody>
      </table>`,
    );
    if (grid === null) throw new Error("expected table");
    expect(grid.headerRows).toBe(2);
    const paths = computeTableCellHeaderPaths(grid);
    const bodyX = paths.find((path) => path.rowIndex === 2 && path.colIndex === 0);
    const bodyY = paths.find((path) => path.rowIndex === 2 && path.colIndex === 1);
    expect(bodyX?.colHeaderPath).toEqual(["Group"]);
    expect(bodyY?.colHeaderPath).toEqual(["Value"]);
    const headerCell = paths.find((path) => path.rowIndex === 0 && path.colIndex === 0);
    expect(headerCell?.colHeaderPath).toEqual(["Group"]);

    const single = parseHtmlTable(
      "<table><thead><tr><td>Group</td><td>Value</td></tr></thead><tbody><tr><td>x</td><td>y</td></tr></tbody></table>",
    );
    if (single === null) throw new Error("expected table");
    const singleHeader = computeTableCellHeaderPaths(single).find(
      (path) => path.rowIndex === 0 && path.colIndex === 0,
    );
    expect(singleHeader?.colHeaderPath).toEqual([]);
  });
});
