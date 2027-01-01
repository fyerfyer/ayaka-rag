import { describe, expect, it } from "vitest";
import {
  makeBlockId,
  makeChunkContentHash,
  makeChunkId,
  makeDocumentId,
  makeTableCellId,
  makeTableId,
  normalizeTextKey,
  stableHash,
  utcNow,
} from "../../src/domain/ids.js";
import { EmbeddingError, ParserError, VectorStoreError } from "../../src/errors.js";

describe("canonical ids and hashes", () => {
  it("builds deterministic ids matching the design", () => {
    const documentId = makeDocumentId("abcdef0123456789abcdef");
    expect(documentId).toBe("doc-abcdef0123456789");
    expect(makeBlockId(documentId, 1, 2)).toBe("b-abcdef01-0001-0002");
    expect(makeTableId(documentId, 2, 0)).toBe("t-abcdef01-0002-0000");
    expect(makeTableCellId("t-abcdef01-0002-0000", 3, 4)).toBe("t-abcdef01-0002-0000-r0003c0004");
    expect(makeChunkId(documentId, 5)).toBe("c-abcdef01-00005");
  });

  it("hashes deterministically and separates parts", () => {
    expect(stableHash("a", "b")).toBe(stableHash("a", "b"));
    expect(stableHash("a", "b")).not.toBe(stableHash("ab", ""));
    expect(stableHash("a", "b")).toHaveLength(16);
    expect(makeChunkContentHash("hello")).toHaveLength(64);
    expect(normalizeTextKey("  Hello \n  WORLD  ")).toBe("hello world");
  });

  it("formats timestamps as UTC seconds", () => {
    expect(utcNow()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });
});

describe("error model", () => {
  it("preserves code, cause and retryable flags", () => {
    const cause = new Error("root");
    const parser = new ParserError("parse failed", {
      code: "http_error",
      retryable: true,
      status: 503,
      cause,
    });
    expect(parser).toBeInstanceOf(Error);
    expect(parser.name).toBe("ParserError");
    expect(parser.code).toBe("http_error");
    expect(parser.retryable).toBe(true);
    expect(parser.status).toBe(503);
    expect(parser.cause).toBe(cause);

    expect(new EmbeddingError("x").retryable).toBe(false);
    expect(new VectorStoreError("y", { retryable: true }).retryable).toBe(true);
  });
});
