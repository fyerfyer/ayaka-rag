import { describe, expect, it } from "vitest";
import { PROJECTION_CONFIG } from "../../../src/config/index.js";
import { buildTableProjectionChunks } from "../../../src/indexing/table-projections.js";
import { normalizeParsed } from "../../../src/ingestion/normalizer/index.js";
import {
  computeTableCellHeaderPaths,
  parseHtmlTable,
  parseMarkdownTable,
} from "../../../src/ingestion/tables/index.js";
import { baseInput, tableHtml } from "./normalizer-helpers.js";

describe("normalizeParsed", () => {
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
