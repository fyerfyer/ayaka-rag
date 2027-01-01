import { describe, expect, it } from "vitest";
import { chunkBlocks, getChunkingHash } from "../../../src/indexing/chunking/index.js";
import { loadLanguageResource } from "../../../src/resources.js";
import { block, documentId } from "./chunking-helpers.js";

describe("chunkBlocks", () => {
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
