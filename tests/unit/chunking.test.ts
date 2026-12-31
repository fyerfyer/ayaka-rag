import { describe, expect, it } from "vitest";
import { CHUNKING_CONFIG } from "../../src/config/index.js";
import { chunkBlocks, getChunkingHash } from "../../src/indexing/chunking.js";
import { type Block, makeChunkContentHash, makeChunkId } from "../../src/models.js";
import { loadLanguageResource } from "../../src/resources.js";

const documentId = "doc-0123456789abcdef";

interface BlockSpec {
  id?: string;
  pageIndex?: number;
  orderIndex?: number;
  type?: string;
  text: string;
  sectionPath?: string[];
}

function block(spec: BlockSpec): Block {
  const pageIndex = spec.pageIndex ?? 1;
  const orderIndex = spec.orderIndex ?? 0;
  return {
    id: spec.id ?? `block-${pageIndex}-${orderIndex}`,
    documentId,
    pageIndex,
    orderIndex,
    type: spec.type ?? "text",
    text: spec.text,
    sectionPath: spec.sectionPath ?? ["Section"],
    bbox: null,
    level: null,
    metadata: {},
  };
}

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

  it("does not split oversized title, heading, or formula blocks and drops heading-only chunks", () => {
    const headingText = "This heading is definitely longer than ten characters";
    const formulaText = "a + b + c + d + e + f";
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-h", type: "heading", text: headingText, sectionPath: ["S"] }),
        block({ id: "b-f", type: "formula", text: formulaText, sectionPath: ["S"] }),
      ],
      maxChars: 10,
    });
    expect(chunks.map((chunk) => chunk.text)).toEqual([formulaText]);
    expect(chunks.every((chunk) => chunk.metadata.split === undefined)).toBe(true);
    expect(chunks.every((chunk) => Object.keys(chunk.metadata).length === 0)).toBe(true);

    expect(
      chunkBlocks({
        documentId,
        blocks: [
          block({ id: "b-only-h", type: "heading", text: "Only Heading", sectionPath: ["S"] }),
        ],
      }),
    ).toEqual([]);
    expect(
      chunkBlocks({
        documentId,
        blocks: [
          block({ id: "b-h1", type: "heading", text: "First Heading", sectionPath: ["S1"] }),
          block({ id: "b-h2", type: "heading", text: "Second Heading", sectionPath: ["S2"] }),
        ],
      }),
    ).toEqual([]);
  });

  it("carries leading title/heading blocks into the first split piece of oversized text", () => {
    const headingText = "Abstract";
    const bodyText =
      "First sentence gives the method and evidence in enough detail. Second sentence continues the explanation with more facts. Third sentence finishes the abstract with a conclusion.";
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-h", type: "heading", text: headingText, sectionPath: ["Doc", "Abstract"] }),
        block({ id: "b-body", type: "text", text: bodyText, sectionPath: ["Doc", "Abstract"] }),
      ],
      documentTitle: "Doc",
      maxChars: 60,
    });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]?.text.startsWith(`${headingText}\n\n`)).toBe(true);
    expect(chunks[0]?.text).toContain("First sentence");
    expect(chunks.every((chunk) => chunk.text.length <= 60)).toBe(true);
    expect(chunks.every((chunk) => chunk.metadata.split === true)).toBe(true);
    expect(chunks[0]?.blockIds).toEqual(["b-h", "b-body"]);
    expect(chunks.slice(1).every((chunk) => chunk.blockIds.length === 1)).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join(" ")).toContain("Third sentence finishes");
    expect(chunks.some((chunk) => chunk.text.trim() === headingText)).toBe(false);
    expect(chunks[0]?.embeddingText.match(/Abstract/g)).toHaveLength(1);

    const titleCarry = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-title", type: "title", text: "Doc Title", sectionPath: ["Doc Title"] }),
        block({
          id: "b-body",
          type: "text",
          text: "First sentence gives enough detail. Second sentence completes the body.",
          sectionPath: ["Doc Title"],
        }),
      ],
      maxChars: 50,
    });
    expect(titleCarry[0]?.text.startsWith("Doc Title\n\n")).toBe(true);
    expect(titleCarry.every((chunk) => chunk.text.length <= 50)).toBe(true);
    expect(titleCarry.some((chunk) => chunk.text.trim() === "Doc Title")).toBe(false);
  });

  it("drops a heading-only prefix when the budget cannot fit it with body content", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-h",
          type: "heading",
          text: "H".repeat(30),
          sectionPath: ["Doc", "Long Heading"],
        }),
        block({
          id: "b-body",
          type: "text",
          text: "Alpha beta gamma. Delta epsilon.",
          sectionPath: ["Doc", "Long Heading"],
        }),
      ],
      documentTitle: "Doc",
      maxChars: 30,
    });
    expect(chunks.map((chunk) => chunk.text)).not.toContain("H".repeat(30));
    expect(chunks.every((chunk) => chunk.text.length <= 30)).toBe(true);
    expect(chunks.map((chunk) => chunk.text)).toEqual(["Alpha beta gamma.", "Delta epsilon."]);
    expect(chunks.every((chunk) => chunk.blockIds.includes("b-h"))).toBe(false);
  });

  it("does not carry a heading across section boundaries into oversized text", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-h", type: "heading", text: "Previous Heading", sectionPath: ["Prev"] }),
        block({
          id: "b-body",
          type: "text",
          text: "Alpha beta gamma. Delta epsilon zeta. Eta theta.",
          sectionPath: ["Next"],
        }),
      ],
      maxChars: 22,
    });
    expect(chunks.every((chunk) => !chunk.text.includes("Previous Heading"))).toBe(true);
    expect(chunks.every((chunk) => chunk.sectionPath[0] === "Next")).toBe(true);
    expect(chunks.every((chunk) => chunk.text.length <= 22)).toBe(true);
  });

  it("keeps heading carry within maxChars when the body starts with whitespace", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-h", type: "heading", text: "H", sectionPath: ["Doc", "Long Heading"] }),
        block({
          id: "b-body",
          type: "text",
          text: "       abcdefghijklmnopqrstuvwxyz",
          sectionPath: ["Doc", "Long Heading"],
        }),
      ],
      maxChars: 10,
    });
    expect(chunks.every((chunk) => chunk.text.length <= 10)).toBe(true);
    expect(chunks[0]?.text).toBe("H\n\nabcdefg");
    expect(chunks.some((chunk) => chunk.text.trim() === "H")).toBe(false);
    expect(
      chunks.map((chunk, index) => (index === 0 ? chunk.text.slice(3) : chunk.text)).join(""),
    ).toBe("abcdefghijklmnopqrstuvwxyz");
  });

  it("drops heading carry when a surrogate first code point would exceed maxChars", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-h", type: "heading", text: "H", sectionPath: ["Doc", "Long Heading"] }),
        block({
          id: "b-body",
          type: "text",
          text: "😀abcdef",
          sectionPath: ["Doc", "Long Heading"],
        }),
      ],
      documentTitle: "Doc",
      maxChars: 4,
    });
    expect(chunks.every((chunk) => chunk.text.length <= 4)).toBe(true);
    expect(chunks.map((chunk) => chunk.text)).toEqual(["😀ab", "cdef"]);
    expect(chunks.every((chunk) => chunk.sectionPath.includes("Long Heading"))).toBe(true);
    expect(chunks[0]?.embeddingText).toContain("Long Heading");
  });

  it("carries a heading with exactly one character of first-piece budget", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({ id: "b-h", type: "heading", text: "H", sectionPath: ["Doc", "Long Heading"] }),
        block({
          id: "b-body",
          type: "text",
          text: "abcdef",
          sectionPath: ["Doc", "Long Heading"],
        }),
      ],
      maxChars: 4,
    });
    expect(chunks.map((chunk) => chunk.text)).toEqual(["H\n\na", "bcde", "f"]);
    expect(chunks.every((chunk) => chunk.text.length <= 4)).toBe(true);
    expect(chunks[0]?.blockIds).toEqual(["b-h", "b-body"]);
  });

  it("builds and truncates embeddingText from document title and section path", () => {
    const withBoth = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-1",
          text: "Body text",
          sectionPath: ["Chapter 1", "Section 2"],
        }),
      ],
      documentTitle: "My Doc",
    });
    expect(withBoth[0]?.embeddingText).toBe("My Doc | Chapter 1 | Section 2\nBody text");

    const truncated = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-1",
          text: "Body text",
          sectionPath: ["Chapter 1", "Section 2"],
        }),
      ],
      documentTitle: "My Doc",
      maxEmbeddingChars: 12,
    });
    expect(truncated[0]?.embeddingText).toBe("My Doc | Cha");
    expect(truncated[0]?.embeddingText.length).toBe(12);
    expect(truncated[0]?.text).toBe("Body text");

    const withoutTitle = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-1", text: "Body text", sectionPath: ["Chapter 1"] })],
    });
    expect(withoutTitle[0]?.embeddingText).toBe("Chapter 1\nBody text");

    const withoutContext = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-1", text: "Body text", sectionPath: [] })],
    });
    expect(withoutContext[0]?.embeddingText).toBe("Body text");

    const titleOnly = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-1", text: "Body text", sectionPath: [] })],
      documentTitle: "Only Title",
    });
    expect(titleOnly[0]?.embeddingText).toBe("Only Title\nBody text");
  });

  it("adds deduped filename/source context and search-normalized surfaces to embeddingText", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-ref",
          text: "图 4 结构示意图",
          sectionPath: ["S"],
        }),
      ],
      documentTitle: "光缆标准",
      documentFilename: "20260615-YDT1258.3-2009-室内光缆.pdf",
      documentSourcePath: "/docs/cable/20260615-YDT1258.3-2009-室内光缆.pdf",
    });
    expect(chunks[0]?.text).toBe("图 4 结构示意图");
    expect(chunks[0]?.embeddingText).toContain(
      "光缆标准 | 20260615-YDT1258.3-2009-室内光缆 | /docs/cable/20260615-YDT1258.3-2009-室内光缆",
    );
    expect(chunks[0]?.embeddingText).toContain("图4结构示意图");

    const deduped = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-body", text: "Body", sectionPath: [] })],
      documentTitle: "report",
      documentFilename: "report.pdf",
      documentSourcePath: "/docs/report.pdf",
    });
    expect(deduped[0]?.embeddingText).toBe("report | /docs/report.pdf\nBody");
  });

  it("dedupes cross-context parts and body surface duplicates without changing text", () => {
    const chunks = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-dup",
          type: "text",
          text: "Section Two\n\nBody with Section Two mentioned again.",
          sectionPath: ["Doc Title", "Section Two"],
        }),
      ],
      documentTitle: "Doc Title",
      documentFilename: "Doc Title.pdf",
      documentSourcePath: "/docs/doc-title.pdf",
    });
    const chunk = chunks[0];
    expect(chunk?.text).toBe("Section Two\n\nBody with Section Two mentioned again.");
    expect(chunk?.embeddingText).toBe(
      "Doc Title | /docs/doc-title.pdf\nSection Two\n\nBody with Section Two mentioned again.",
    );
    expect(
      chunk?.embeddingText.startsWith("Doc Title | /docs/doc-title.pdf\nSection Two\n\n"),
    ).toBe(true);
    expect(chunk?.embeddingText.split("\n")[1]).toBe("Section Two");

    const normalized = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-norm",
          text: "  HEADING   one\n\nbody",
          sectionPath: ["heading one"],
        }),
      ],
      documentTitle: " heading  ONE ",
      documentFilename: "file.pdf",
      documentSourcePath: "/docs/file.pdf",
    });
    expect(normalized[0]?.embeddingText).toBe("file | /docs/file.pdf\nHEADING one\n\nbody");

    const pipeSegments = chunkBlocks({
      documentId,
      blocks: [
        block({
          id: "b-pipe",
          type: "text",
          text: "Doc | Cap | Heading | columns: A | rows: x",
          sectionPath: ["Doc", "Heading"],
        }),
      ],
      documentTitle: "Doc",
    });
    expect(pipeSegments[0]?.embeddingText).toBe("Doc | Cap | Heading | columns: A | rows: x");
  });

  it("keeps surrogate pairs intact when splitting chunks and truncating embeddingText", () => {
    const hasLoneSurrogate = (text: string): boolean => {
      for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(index + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          index += 1;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const original = "ab😀cd😀😀ef";
    const split = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-emoji", text: original, sectionPath: [] })],
      maxChars: 4,
    });
    expect(split.map((chunk) => chunk.text).join("")).toBe(original);
    for (const chunk of split) {
      expect(hasLoneSurrogate(chunk.text), chunk.text).toBe(false);
      expect(hasLoneSurrogate(chunk.embeddingText), chunk.embeddingText).toBe(false);
    }
    expect(split.some((chunk) => chunk.text.includes("😀"))).toBe(true);

    const singleBudget = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-emoji-one", text: "😀a", sectionPath: [] })],
      maxChars: 1,
    });
    expect(singleBudget.map((chunk) => chunk.text)).toEqual(["😀", "a"]);
    expect(singleBudget[0]?.text.length).toBe(2);
    for (const chunk of singleBudget) {
      expect(hasLoneSurrogate(chunk.text)).toBe(false);
      expect(hasLoneSurrogate(chunk.embeddingText)).toBe(false);
    }

    const onlyEmoji = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-emoji-only", text: "😀", sectionPath: [] })],
      maxChars: 1,
    });
    expect(onlyEmoji.map((chunk) => chunk.text)).toEqual(["😀"]);

    const truncated = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-embedding-emoji", text: "😀😀", sectionPath: [] })],
      maxChars: 10,
      maxEmbeddingChars: 3,
    });
    expect(truncated[0]?.embeddingText).toBe("😀");
    expect(hasLoneSurrogate(truncated[0]?.embeddingText ?? "")).toBe(false);

    const singleEmbeddingBudget = chunkBlocks({
      documentId,
      blocks: [block({ id: "b-embedding-one", text: "😀abc", sectionPath: [] })],
      maxChars: 10,
      maxEmbeddingChars: 1,
    });
    expect(singleEmbeddingBudget[0]?.embeddingText).toBe("😀");
    expect(hasLoneSurrogate(singleEmbeddingBudget[0]?.embeddingText ?? "")).toBe(false);
  });

  it("accepts explicit language locales for sentence splitting", () => {
    const zh = chunkBlocks({
      documentId,
      language: "zh",
      blocks: [
        block({
          id: "b-zh",
          text: "第一句内容。第二句内容。第三句内容。",
          sectionPath: [],
        }),
      ],
      maxChars: 7,
    });
    expect(zh.map((chunk) => chunk.text)).toEqual(["第一句内容。", "第二句内容。", "第三句内容。"]);

    const en = chunkBlocks({
      documentId,
      language: "en",
      blocks: [
        block({
          id: "b-en",
          text: "First sentence. Second sentence.",
          sectionPath: [],
        }),
      ],
      maxChars: 20,
    });
    expect(en.map((chunk) => chunk.text)).toEqual(["First sentence.", "Second sentence."]);
  });

  it("computes language- and table-label-aware chunking hashes", () => {
    const en = loadLanguageResource("en");
    const zh = loadLanguageResource("zh");
    expect(getChunkingHash()).toBe(getChunkingHash(en));
    expect(getChunkingHash("en")).toBe(getChunkingHash(en));
    expect(getChunkingHash("zh")).toBe(getChunkingHash(zh));
    expect(getChunkingHash(en)).not.toBe(getChunkingHash(zh));
    expect(getChunkingHash(en)).not.toBe("5b73ee8854a2075126824709474bf609");
    expect(getChunkingHash(en)).toBe("4419172da09c0d954bf92e9c2e7efef1");
    expect(getChunkingHash(zh)).toBe("a4c6085e327c960d2c7a24dcccf1399f");
    expect(
      getChunkingHash({
        language: "en",
        tableProjection: { ...en.tableProjection, columnsLabel: "cols" },
      }),
    ).not.toBe(getChunkingHash(en));
  });

  it("is deterministic and does not mutate its inputs", () => {
    const blocks = [
      block({ id: "b-2", orderIndex: 2, text: "Second", sectionPath: ["B"] }),
      block({ id: "b-1", orderIndex: 1, text: "First", sectionPath: ["A"] }),
      block({
        id: "b-3",
        orderIndex: 3,
        type: "text",
        text: "long sentence one. long sentence two.",
        sectionPath: ["C"],
      }),
    ];
    for (const item of blocks) Object.freeze(item.sectionPath);
    for (const item of blocks) Object.freeze(item);
    Object.freeze(blocks);

    const snapshot = JSON.stringify(blocks);
    const first = chunkBlocks({ documentId, blocks, documentTitle: "Doc", maxChars: 20 });
    const second = chunkBlocks({ documentId, blocks, documentTitle: "Doc", maxChars: 20 });

    expect(first).toEqual(second);
    expect(JSON.stringify(blocks)).toBe(snapshot);
    expect(blocks.map((item) => item.id)).toEqual(["b-2", "b-1", "b-3"]);
    expect(first[0]?.sectionPath).not.toBe(blocks[1]?.sectionPath);
  });
});
