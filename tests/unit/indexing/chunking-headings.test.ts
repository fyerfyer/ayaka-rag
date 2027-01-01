import { describe, expect, it } from "vitest";
import { chunkBlocks } from "../../../src/indexing/chunking/index.js";
import { block, documentId } from "./chunking-helpers.js";

describe("chunkBlocks", () => {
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
});
