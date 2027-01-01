import { describe, expect, it } from "vitest";
import { CHUNKING_CONFIG } from "../../../src/config/index.js";
import { makeChunkContentHash, makeChunkId } from "../../../src/domain/ids.js";
import { chunkBlocks } from "../../../src/indexing/chunking/index.js";
import { block, documentId } from "./chunking-helpers.js";

describe("chunkBlocks", () => {
  it("exposes the fixed section_max configuration", () => {
    expect(CHUNKING_CONFIG).toEqual({
      strategy: "section_max",
      maxChars: 1800,
      maxEmbeddingChars: 12000,
    });
  });

  it("sorts blocks by page/order, groups consecutive section paths, and builds chunk fields", () => {
    const introHeading = block({
      id: "b-intro-heading",
      pageIndex: 1,
      orderIndex: 0,
      type: "heading",
      text: "Intro",
      sectionPath: ["Intro"],
    });
    const introBody = block({
      id: "b-intro-body",
      pageIndex: 1,
      orderIndex: 1,
      type: "text",
      text: "Body B",
      sectionPath: ["Intro"],
    });
    const nextText = block({
      id: "b-next-text",
      pageIndex: 1,
      orderIndex: 2,
      type: "text",
      text: "Next section",
      sectionPath: ["Next"],
    });
    const nextList = block({
      id: "b-next-list",
      pageIndex: 1,
      orderIndex: 3,
      type: "list",
      text: "item",
      sectionPath: ["Next"],
    });
    const nextFormula = block({
      id: "b-next-formula",
      pageIndex: 1,
      orderIndex: 4,
      type: "formula",
      text: "x = 1",
      sectionPath: ["Next"],
    });
    const nextCode = block({
      id: "b-next-code",
      pageIndex: 1,
      orderIndex: 5,
      type: "code",
      text: "const y = 2;",
      sectionPath: ["Next"],
    });
    const nextFootnote = block({
      id: "b-next-footnote",
      pageIndex: 1,
      orderIndex: 6,
      type: "footnote",
      text: "note",
      sectionPath: ["Next"],
    });
    const appendix = block({
      id: "b-appendix",
      pageIndex: 1,
      orderIndex: 7,
      type: "title",
      text: "Appendix",
      sectionPath: ["Appendix"],
    });
    const pageTwo = block({
      id: "b-page-two",
      pageIndex: 2,
      orderIndex: 0,
      type: "text",
      text: "Second page",
      sectionPath: ["Intro"],
    });

    const chunks = chunkBlocks({
      documentId,
      blocks: [
        pageTwo,
        nextCode,
        introBody,
        nextList,
        appendix,
        introHeading,
        nextFootnote,
        nextFormula,
        nextText,
      ],
      documentTitle: "Doc Title",
    });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "Intro\n\nBody B",
      "Next section\n\nitem\n\nx = 1\n\nconst y = 2;\n\nnote",
      "Second page",
    ]);
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual([0, 1, 2]);
    expect(chunks.map((chunk) => chunk.id)).toEqual([
      makeChunkId(documentId, 0),
      makeChunkId(documentId, 1),
      makeChunkId(documentId, 2),
    ]);
    expect(chunks.map((chunk) => chunk.blockIds)).toEqual([
      ["b-intro-heading", "b-intro-body"],
      ["b-next-text", "b-next-list", "b-next-formula", "b-next-code", "b-next-footnote"],
      ["b-page-two"],
    ]);
    expect(chunks.map((chunk) => chunk.sectionPath)).toEqual([["Intro"], ["Next"], ["Intro"]]);
    expect(chunks[0]).toMatchObject({
      documentId,
      text: "Intro\n\nBody B",
      embeddingText: "Doc Title\nIntro\n\nBody B",
      pageStart: 1,
      pageEnd: 1,
      chunkType: "text",
      contentHash: makeChunkContentHash("Intro\n\nBody B"),
      tableId: null,
      cellIds: [],
      rowIndex: null,
      headerPath: [],
      unit: "",
      metadata: {},
    });
    expect(chunks[1]?.embeddingText).toBe(
      "Doc Title | Next\nNext section\n\nitem\n\nx = 1\n\nconst y = 2;\n\nnote",
    );
    expect(chunks[2]?.pageStart).toBe(2);
    expect(chunks[2]?.pageEnd).toBe(2);
  });

  it("tracks min/max pages for a group spanning multiple pages", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-1", pageIndex: 1, orderIndex: 0, text: "page one", sectionPath: ["S"] }),
        block({ id: "b-2", pageIndex: 2, orderIndex: 0, text: "page two", sectionPath: ["S"] }),
      ],
    });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      text: "page one\n\npage two",
      pageStart: 1,
      pageEnd: 2,
      blockIds: ["b-1", "b-2"],
    });
  });

  it("skips non-text block types and whitespace-only blocks", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ orderIndex: 0, type: "text", text: "A" }),
        block({ orderIndex: 1, type: "aside", text: "header aside" }),
        block({ orderIndex: 2, type: "page_number", text: "2" }),
        block({ orderIndex: 3, type: "table", text: "A | B" }),
        block({ orderIndex: 4, type: "image", text: "caption" }),
        block({ orderIndex: 5, type: "unknown_type", text: "mystery" }),
        block({ orderIndex: 6, type: "text", text: "   \n\t " }),
        block({ orderIndex: 7, type: "text", text: "B" }),
      ],
    });

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toBe("A\n\nB");
    expect(chunks[0]?.blockIds).toEqual(["block-1-0", "block-1-7"]);

    expect(chunkBlocks({ documentId, blocks: [] })).toEqual([]);
    expect(
      chunkBlocks({
        documentId,
        blocks: [
          block({ orderIndex: 0, type: "aside", text: "aside" }),
          block({ orderIndex: 1, type: "page_number", text: "1" }),
          block({ orderIndex: 2, type: "table", text: "table" }),
          block({ orderIndex: 3, type: "image", text: "image" }),
          block({ orderIndex: 4, type: "text", text: " \n " }),
        ],
      }),
    ).toEqual([]);
  });

  it("flushes when the joined text would exceed maxChars", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ orderIndex: 0, text: "abc" }),
        block({ orderIndex: 1, text: "de" }),
        block({ orderIndex: 2, text: "fgh" }),
        block({ orderIndex: 3, text: "1234567" }),
      ],
      maxChars: 10,
    });
    expect(chunks.map((chunk) => chunk.text)).toEqual(["abc\n\nde", "fgh", "1234567"]);
    expect(chunks.map((chunk) => chunk.blockIds)).toEqual([
      ["block-1-0", "block-1-1"],
      ["block-1-2"],
      ["block-1-3"],
    ]);

    const exactFit = chunkBlocks({
      documentId,
      blocks: [
        block({ orderIndex: 0, text: "abc" }),
        block({ orderIndex: 1, text: "de" }),
        block({ orderIndex: 2, text: "x" }),
      ],
      maxChars: 7,
    });
    expect(exactFit.map((chunk) => chunk.text)).toEqual(["abc\n\nde", "x"]);
  });

  it("flushes on sectionPath changes", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ orderIndex: 0, text: "one", sectionPath: ["A"] }),
        block({ orderIndex: 1, text: "two", sectionPath: ["A"] }),
        block({ orderIndex: 2, text: "three", sectionPath: ["A", "B"] }),
        block({ orderIndex: 3, text: "four", sectionPath: ["A"] }),
      ],
    });
    expect(chunks.map((chunk) => chunk.text)).toEqual(["one\n\ntwo", "three", "four"]);
    expect(chunks.map((chunk) => chunk.sectionPath)).toEqual([["A"], ["A", "B"], ["A"]]);
  });

  it("splits oversized splittable blocks by sentence with split metadata", () => {
    const longText = "Alpha beta gamma. Delta epsilon zeta. Eta theta iota.";
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-intro", orderIndex: 0, text: "Intro", sectionPath: ["S"] }),
        block({ id: "b-long", orderIndex: 1, text: longText, sectionPath: ["S"] }),
        block({ id: "b-after", orderIndex: 2, text: "After", sectionPath: ["S"] }),
      ],
      documentTitle: "Title",
      maxChars: 25,
    });

    expect(chunks.map((chunk) => chunk.text)).toEqual([
      "Intro",
      "Alpha beta gamma.",
      "Delta epsilon zeta.",
      "Eta theta iota.",
      "After",
    ]);
    expect(chunks[0]).toMatchObject({ metadata: {}, blockIds: ["b-intro"] });
    expect(chunks[4]).toMatchObject({ metadata: {}, blockIds: ["b-after"] });
    for (const chunk of chunks.slice(1, 4)) {
      expect(chunk.metadata).toEqual({ split: true });
      expect(chunk.blockIds).toEqual(["b-long"]);
      expect(chunk.sectionPath).toEqual(["S"]);
      expect(chunk.pageStart).toBe(1);
      expect(chunk.pageEnd).toBe(1);
      expect(chunk.text.length).toBeLessThanOrEqual(25);
      expect(chunk.contentHash).toBe(makeChunkContentHash(chunk.text));
      expect(chunk.embeddingText).toBe(`Title | S\n${chunk.text}`);
    }
    expect(chunks.map((chunk) => chunk.chunkIndex)).toEqual([0, 1, 2, 3, 4]);
    expect(chunks.map((chunk) => chunk.id)).toEqual(
      [0, 1, 2, 3, 4].map((i) => makeChunkId(documentId, i)),
    );
  });

  it("hard-wraps an oversized sentence and splits list/code/footnote blocks", () => {
    const hardWrapped = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-hard",
          text: "abcdefghijklmnopqrstuvwxy",
          sectionPath: [],
        }),
      ],
      maxChars: 10,
    });
    expect(hardWrapped.map((chunk) => chunk.text)).toEqual(["abcdefghij", "klmnopqrst", "uvwxy"]);
    expect(hardWrapped.every((chunk) => chunk.metadata.split === true)).toBe(true);
    expect(hardWrapped.every((chunk) => chunk.blockIds[0] === "b-hard")).toBe(true);

    for (const type of ["text", "list", "code", "footnote"]) {
      const splitChunks = chunkBlocks({
        documentId,
        blocks: [
          block({ id: `b-${type}`, type, text: "Sentence one. Sentence two.", sectionPath: [] }),
        ],
        maxChars: 15,
      });
      expect(splitChunks.map((chunk) => chunk.text)).toEqual(["Sentence one.", "Sentence two."]);
      expect(splitChunks.every((chunk) => chunk.metadata.split === true)).toBe(true);
      expect(splitChunks.every((chunk) => chunk.blockIds[0] === `b-${type}`)).toBe(true);
    }
  });
});
