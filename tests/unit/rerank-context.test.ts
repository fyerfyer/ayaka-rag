import { describe, expect, it } from "vitest";
import {
  buildRerankCandidateText,
  queryBodyCoverage,
  RERANK_METADATA_COVERAGE_THRESHOLD,
} from "../../src/retrieval/rerank-context.js";

describe("rerank context policy", () => {
  it("exposes the fixed metadata coverage threshold", () => {
    expect(RERANK_METADATA_COVERAGE_THRESHOLD).toBe(0.4);
  });

  it("computes unique query token coverage over normalized body tokens", () => {
    expect(queryBodyCoverage([], "alpha beta")).toBe(0);
    expect(queryBodyCoverage(["alpha", "beta"], "alpha beta")).toBe(1);
    expect(queryBodyCoverage(["alpha", "beta"], "alpha beta alpha")).toBe(1);
    expect(queryBodyCoverage(["alpha", "alpha"], "alpha")).toBe(1);
    expect(queryBodyCoverage(["alpha", "beta", "gamma"], "alpha only")).toBeCloseTo(1 / 3);
    expect(queryBodyCoverage(["alpha", "missing"], "")).toBe(0);
    // Normalization lowercases and projects CJK bigrams exactly like the lexical pipeline.
    expect(queryBodyCoverage(["人工", "工智"], "人工智能")).toBe(1);
    expect(queryBodyCoverage(["ydt125832009"], "YD/T 1258.3-2009")).toBe(1);
  });

  it("uses body-only text for high-coverage semantic candidates", () => {
    const result = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section"],
      content: "Alpha  beta content",
      maxTextChars: 400,
      queryHasExactIdentifiers: false,
      queryTokens: ["alpha", "beta"],
    });
    expect(result).toEqual({
      text: "Alpha beta content",
      usedDocumentMetadata: false,
      bodyCoverage: 1,
    });
  });

  it("uses document metadata for low-coverage semantic candidates", () => {
    const result = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section", "Subsection"],
      content: "alpha only",
      maxTextChars: 400,
      queryHasExactIdentifiers: false,
      queryTokens: ["alpha", "beta", "gamma"],
    });
    expect(result.usedDocumentMetadata).toBe(true);
    expect(result.bodyCoverage).toBeCloseTo(1 / 3);
    expect(result.text).toBe("Doc Title\ndoc.pdf\nSection\nSubsection\nalpha only");
  });

  it("keeps metadata text exactly at the coverage threshold boundary", () => {
    const result = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section"],
      content: "alpha beta",
      maxTextChars: 400,
      queryHasExactIdentifiers: false,
      queryTokens: ["alpha", "beta", "gamma", "delta", "epsilon"],
    });
    expect(result.bodyCoverage).toBe(0.4);
    expect(result.usedDocumentMetadata).toBe(false);
    expect(result.text).toBe("alpha beta");
  });

  it("always includes metadata for exact identifier queries", () => {
    const highCoverage = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section"],
      content: "alpha beta",
      maxTextChars: 400,
      queryHasExactIdentifiers: true,
      queryTokens: ["alpha", "beta"],
    });
    expect(highCoverage.usedDocumentMetadata).toBe(true);
    expect(highCoverage.text).toBe("Doc Title\ndoc.pdf\nSection\nalpha beta");

    const exactQuery = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section"],
      content: "no overlap",
      maxTextChars: 400,
      queryHasExactIdentifiers: true,
      queryTokens: ["ydt125832009"],
    });
    expect(exactQuery.usedDocumentMetadata).toBe(true);
    expect(exactQuery.bodyCoverage).toBe(0);
  });

  it("falls back to metadata without filename and truncates when over budget", () => {
    const fallbackFull = "Doc Title\nSection\nalpha only";
    const result = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "very-long-filename.pdf",
      sectionPath: ["Section"],
      content: "alpha only",
      maxTextChars: 20,
      queryHasExactIdentifiers: false,
      queryTokens: ["alpha", "missing", "gamma", "delta"],
    });
    expect(result.usedDocumentMetadata).toBe(true);
    expect(result.text).toBe(fallbackFull.slice(0, 20));
    expect(result.text.length).toBe(20);
    expect(result.text).not.toContain("very-long-filename.pdf");
  });

  it("keeps metadata verbatim when it fits within budget", () => {
    const result = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section"],
      content: "alpha only",
      maxTextChars: 100,
      queryHasExactIdentifiers: false,
      queryTokens: ["alpha", "missing", "gamma", "delta"],
    });
    expect(result.text).toBe("Doc Title\ndoc.pdf\nSection\nalpha only");
    expect(result.text.length).toBeLessThanOrEqual(100);
  });

  it("truncates body-only text with existing normalization semantics", () => {
    const result = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section"],
      content: "  ALPHA   body\tcontent with extra spacing  ",
      maxTextChars: 12,
      queryHasExactIdentifiers: false,
      queryTokens: ["alpha"],
    });
    expect(result.usedDocumentMetadata).toBe(false);
    expect(result.bodyCoverage).toBe(1);
    expect(result.text).toBe("ALPHA body c");
  });

  it("falls back to metadata for empty query token lists", () => {
    const result = buildRerankCandidateText({
      documentTitle: "Doc Title",
      documentFilename: "doc.pdf",
      sectionPath: ["Section"],
      content: "body content",
      maxTextChars: 400,
      queryHasExactIdentifiers: false,
      queryTokens: [],
    });
    expect(result.bodyCoverage).toBe(0);
    expect(result.usedDocumentMetadata).toBe(true);
    expect(result.text).toBe("Doc Title\ndoc.pdf\nSection\nbody content");
  });
});
