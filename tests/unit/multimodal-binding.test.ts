import { describe, expect, it } from "vitest";
import type { Block, ImageAsset } from "../../src/adapters.js";
import { CHUNKING_CONFIG, PROJECTION_CONFIG } from "../../src/config/index.js";
import type { Chunk } from "../../src/domain/chunks.js";
import {
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeFigureId,
} from "../../src/domain/ids.js";
import { buildDocumentChunks } from "../../src/indexing/chunking/index.js";
import { bindImages } from "../../src/indexing/multimodal.js";

const documentId = "doc-0123456789abcdef";

function makeBlock(overrides: Partial<Block> & { pageIndex: number; orderIndex: number }): Block {
  return {
    id: makeBlockId(documentId, overrides.pageIndex, overrides.orderIndex),
    documentId,
    type: "text",
    text: "body",
    sectionPath: ["Section"],
    bbox: null,
    level: null,
    metadata: {},
    ...overrides,
  };
}

function makeImageBlock(
  pageIndex: number,
  orderIndex: number,
  text: string,
  overrides: Partial<Block> = {},
): Block {
  const id = makeBlockId(documentId, pageIndex, orderIndex);
  return makeBlock({
    pageIndex,
    orderIndex,
    type: "image",
    text,
    metadata: {
      figureId: makeFigureId(documentId, pageIndex, orderIndex),
      image_asset: `${id}.png`,
    },
    ...overrides,
  });
}

function makeTextChunk(
  chunkIndex: number,
  blockIds: string[],
  text: string,
  overrides: Partial<Chunk> = {},
): Chunk {
  return {
    id: makeChunkId(documentId, chunkIndex),
    documentId,
    chunkIndex,
    text,
    embeddingText: text,
    pageStart: 1,
    pageEnd: 1,
    sectionPath: ["Section"],
    blockIds,
    chunkType: "text",
    contentHash: makeChunkContentHash(text),
    tableId: null,
    cellIds: [],
    rowIndex: null,
    headerPath: [],
    unit: "",
    metadata: {},
    ...overrides,
  };
}

describe("multimodal inline_neighbor binding", () => {
  it("binds image text to the nearest same-page same-section text chunk with deterministic tie-break", () => {
    const b0 = makeBlock({ pageIndex: 1, orderIndex: 0, text: "chunk zero", sectionPath: ["A"] });
    const b2 = makeBlock({ pageIndex: 1, orderIndex: 2, text: "chunk two", sectionPath: ["A"] });
    const b4 = makeBlock({ pageIndex: 1, orderIndex: 4, text: "chunk four", sectionPath: ["A"] });
    const image = makeImageBlock(1, 3, "Figure caption", { sectionPath: ["A"] });
    const chunks = [
      makeTextChunk(0, [b0.id], "chunk zero", { sectionPath: ["A"] }),
      makeTextChunk(1, [b2.id], "chunk two", { sectionPath: ["A"] }),
      makeTextChunk(2, [b4.id], "chunk four", { sectionPath: ["A"] }),
    ];
    const asset: ImageAsset = {
      blockId: image.id,
      name: `${image.id}.png`,
      mimeType: "image/png",
      data: new Uint8Array([1]),
    };

    const result = bindImages({
      documentId,
      blocks: [b0, b2, image, b4],
      textChunks: chunks,
      imageAssets: [asset],
      config: PROJECTION_CONFIG.multimodal,
      maxChunkChars: CHUNKING_CONFIG.maxChars,
    });

    // Nearest blocks at order 2 (previous, distance 1) and order 4 (next, distance 1): previous wins.
    expect(result.fallbackChunks).toEqual([]);
    expect(result.textChunks[1]?.text).toBe("chunk two\n\nFigure caption");
    expect(result.textChunks[1]?.blockIds).toEqual([b2.id, image.id]);
    expect(result.textChunks[1]?.metadata).toMatchObject({
      binding: "inline_neighbor",
      linkedFigureIds: [makeFigureId(documentId, 1, 3)],
      media: [
        {
          figureId: makeFigureId(documentId, 1, 3),
          blockId: image.id,
          page: 1,
          kind: "image",
          assetName: `${image.id}.png`,
          mimeType: "image/png",
        },
      ],
    });
    expect(result.textChunks[0]?.text).toBe("chunk zero");
    expect(result.textChunks[1]?.metadata).not.toHaveProperty("media", []);
    // Inputs remain untouched.
    expect(chunks[1]?.text).toBe("chunk two");
    expect(chunks[1]?.blockIds).toEqual([b2.id]);
    expect(chunks[1]?.metadata).toEqual({});
  });

  it("does not bind across pages or section paths and falls back to standalone image chunks", () => {
    const b0 = makeBlock({ pageIndex: 1, orderIndex: 0, sectionPath: ["A"] });
    const bOtherSection = makeBlock({ pageIndex: 1, orderIndex: 2, sectionPath: ["B"] });
    const imageDifferentSection = makeImageBlock(1, 1, "Other section caption", {
      sectionPath: ["C"],
    });
    const imageDifferentPage = makeImageBlock(2, 0, "Next page caption", { sectionPath: ["A"] });
    const chunks = [
      makeTextChunk(0, [b0.id], "only A", { sectionPath: ["A"] }),
      makeTextChunk(1, [bOtherSection.id], "only B", { sectionPath: ["B"] }),
    ];
    const result = bindImages({
      documentId,
      blocks: [b0, bOtherSection, imageDifferentSection, imageDifferentPage],
      textChunks: chunks,
      config: PROJECTION_CONFIG.multimodal,
      maxChunkChars: CHUNKING_CONFIG.maxChars,
    });

    expect(result.textChunks.map((chunk) => chunk.text)).toEqual(["only A", "only B"]);
    expect(result.textChunks[0]?.metadata).toEqual({});
    expect(result.fallbackChunks).toHaveLength(2);
    expect(result.fallbackChunks[0]).toMatchObject({
      chunkType: "image",
      text: "Other section caption",
      pageStart: 1,
      pageEnd: 1,
      sectionPath: ["C"],
      blockIds: [imageDifferentSection.id],
      tableId: null,
      cellIds: [],
      rowIndex: null,
      headerPath: [],
      unit: "",
      metadata: {
        binding: "fallback_image",
        linkedFigureIds: [makeFigureId(documentId, 1, 1)],
        media: [
          {
            figureId: makeFigureId(documentId, 1, 1),
            blockId: imageDifferentSection.id,
            page: 1,
            kind: "image",
            assetName: `${imageDifferentSection.id}.png`,
          },
        ],
      },
    });
    expect(result.fallbackChunks[1]?.text).toBe("Next page caption");
    expect(result.fallbackChunks[1]?.sectionPath).toEqual(["A"]);
  });

  it("enforces two images and 600 characters per chunk, truncates long captions, and avoids duplicate text", () => {
    const b0 = makeBlock({ pageIndex: 1, orderIndex: 0 });
    const longCaption = `L${"x".repeat(699)}`;
    const longResult = bindImages({
      documentId,
      blocks: [b0, makeImageBlock(1, 1, longCaption)],
      textChunks: [makeTextChunk(0, [b0.id], "target")],
      config: PROJECTION_CONFIG.multimodal,
      maxChunkChars: CHUNKING_CONFIG.maxChars,
    });
    expect(longResult.textChunks[0]?.text).toBe(`target\n\n${longCaption.slice(0, 598)}`);
    expect((longResult.textChunks[0]?.text.length ?? 0) - "target".length).toBeLessThanOrEqual(
      PROJECTION_CONFIG.multimodal.maxBindingChars,
    );
    expect(longResult.textChunks[0]?.metadata).toMatchObject({
      binding: "inline_neighbor",
      linkedFigureIds: [makeFigureId(documentId, 1, 1)],
      truncatedBinding: true,
    });
    expect(longResult.fallbackChunks).toEqual([]);

    const image1 = makeImageBlock(1, 1, "First caption");
    const image2 = makeImageBlock(1, 2, "Second caption");
    const image3 = makeImageBlock(1, 3, "Third caption");
    const result = bindImages({
      documentId,
      blocks: [b0, image1, image2, image3],
      textChunks: [makeTextChunk(0, [b0.id], "target")],
      config: PROJECTION_CONFIG.multimodal,
      maxChunkChars: CHUNKING_CONFIG.maxChars,
    });
    expect(result.textChunks[0]?.text).toBe("target\n\nFirst caption\n\nSecond caption");
    expect((result.textChunks[0]?.text.length ?? 0) - "target".length).toBeLessThanOrEqual(
      PROJECTION_CONFIG.multimodal.maxBindingChars,
    );
    expect(result.textChunks[0]?.metadata).toMatchObject({
      binding: "inline_neighbor",
      linkedFigureIds: [makeFigureId(documentId, 1, 1), makeFigureId(documentId, 1, 2)],
    });
    expect(result.fallbackChunks).toHaveLength(1);
    expect(result.fallbackChunks[0]?.text).toBe("Third caption");

    const duplicateChunks = [makeTextChunk(0, [b0.id], "target already has Figure caption")];
    const dupResult = bindImages({
      documentId,
      blocks: [b0, makeImageBlock(1, 1, "Figure caption")],
      textChunks: duplicateChunks,
      config: PROJECTION_CONFIG.multimodal,
      maxChunkChars: CHUNKING_CONFIG.maxChars,
    });
    expect(dupResult.textChunks[0]?.text).toBe("target already has Figure caption");
    expect(dupResult.textChunks[0]?.blockIds).toContain(makeBlockId(documentId, 1, 1));
    expect(dupResult.textChunks[0]?.metadata.media).toHaveLength(1);
    expect(dupResult.fallbackChunks).toEqual([]);
  });

  it("skips textless image blocks entirely while retaining canonical data", () => {
    const b0 = makeBlock({ pageIndex: 1, orderIndex: 0 });
    const emptyImage = makeImageBlock(1, 1, "   ");
    const result = bindImages({
      documentId,
      blocks: [b0, emptyImage],
      textChunks: [makeTextChunk(0, [b0.id], "body")],
      config: PROJECTION_CONFIG.multimodal,
      maxChunkChars: CHUNKING_CONFIG.maxChars,
    });
    expect(result.textChunks[0]?.text).toBe("body");
    expect(result.textChunks[0]?.metadata).toEqual({});
    expect(result.fallbackChunks).toEqual([]);
  });

  it("drops heading-only text chunks while image fallback keeps section context", () => {
    const heading = makeBlock({
      pageIndex: 1,
      orderIndex: 0,
      type: "heading",
      text: "Figure Section",
      sectionPath: ["Figure Section"],
    });
    const image = makeImageBlock(1, 1, "Figure caption", { sectionPath: ["Figure Section"] });
    const asset: ImageAsset = {
      blockId: image.id,
      name: `${image.id}.png`,
      mimeType: "image/png",
      data: new Uint8Array([1]),
    };
    const chunks = buildDocumentChunks({
      documentId,
      blocks: [heading, image],
      tables: [],
      cells: [],
      imageAssets: [asset],
    });
    expect(chunks.map((chunk) => chunk.chunkType)).toEqual(["image"]);
    expect(chunks[0]?.text).toBe("Figure caption");
    expect(chunks[0]?.sectionPath).toEqual(["Figure Section"]);
  });

  it("updates embeddingText/contentHash and orders image fallback chunks after table chunks", () => {
    const textBlock = makeBlock({ pageIndex: 1, orderIndex: 0, text: "Body text" });
    const boundImage = makeImageBlock(1, 1, "Bound caption");
    const fallbackImage = makeImageBlock(2, 0, "Caption only image", {
      sectionPath: ["Other"],
    });
    const imageAsset: ImageAsset = {
      blockId: boundImage.id,
      name: `${boundImage.id}.png`,
      mimeType: "image/png",
      data: new Uint8Array([1]),
    };
    const tableId = "t-fixture";
    const tableBlockId = makeBlockId(documentId, 1, 2);
    const tableBlock = makeBlock({
      id: tableBlockId,
      pageIndex: 1,
      orderIndex: 2,
      type: "table",
      text: "H | V\nrow | 1",
      sectionPath: ["Other"],
    });
    const table = {
      id: tableId,
      blockId: tableBlockId,
      documentId,
      pageIndex: 1,
      bbox: null,
      caption: "Table caption",
      footnotes: [],
      nRows: 2,
      nCols: 2,
      headerRows: 1,
      headerCols: 1,
      html: "",
      markdown: "",
      unit: "",
      scale: 1,
    };
    const cells = [
      {
        id: `${tableId}-r0000c0000`,
        tableId,
        documentId,
        rowIndex: 0,
        colIndex: 0,
        rowSpan: 1,
        colSpan: 1,
        text: "H",
        isHeader: true,
        rowHeaderPath: [],
        colHeaderPath: [],
        normalizedText: "",
        numberValue: null,
        unit: "",
        scale: 1,
      },
      {
        id: `${tableId}-r0001c0000`,
        tableId,
        documentId,
        rowIndex: 1,
        colIndex: 0,
        rowSpan: 1,
        colSpan: 1,
        text: "row",
        isHeader: true,
        rowHeaderPath: [],
        colHeaderPath: ["H"],
        normalizedText: "",
        numberValue: null,
        unit: "",
        scale: 1,
      },
      {
        id: `${tableId}-r0001c0001`,
        tableId,
        documentId,
        rowIndex: 1,
        colIndex: 1,
        rowSpan: 1,
        colSpan: 1,
        text: "1",
        isHeader: false,
        rowHeaderPath: ["row"],
        colHeaderPath: ["V"],
        normalizedText: "",
        numberValue: null,
        unit: "",
        scale: 1,
      },
    ];
    const chunks = buildDocumentChunks({
      documentId,
      blocks: [textBlock, boundImage, tableBlock, fallbackImage],
      tables: [table],
      cells,
      documentTitle: "Doc",
      imageAssets: [imageAsset],
    });
    expect(chunks[0]?.text).toBe("Body text\n\nBound caption");
    expect(chunks[0]?.embeddingText).toBe("Doc | Section\nBody text\n\nBound caption");
    expect(chunks[0]?.contentHash).toBe(makeChunkContentHash(chunks[0]?.text ?? ""));
    expect(chunks[0]?.blockIds).toEqual([textBlock.id, boundImage.id]);
    expect(chunks.map((chunk) => chunk.chunkType)).toEqual([
      "text",
      "table_schema",
      "table_row",
      "image",
    ]);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual([0, 1, 2, 3]);
    const fallback = chunks[3];
    expect(fallback?.id).toBe(makeChunkId(documentId, 3));
    expect(fallback?.embeddingText).toBe("Doc | Other\nCaption only image");
    expect(fallback?.metadata).toMatchObject({
      binding: "fallback_image",
      linkedFigureIds: [makeFigureId(documentId, 2, 0)],
    });
  });
});
