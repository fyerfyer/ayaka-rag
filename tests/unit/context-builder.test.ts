import { describe, expect, it } from "vitest";
import type { RetrievedChunk } from "../../src/domain/chunks.js";
import { InvalidArgumentError } from "../../src/errors.js";
import { buildContext } from "../../src/retrieval/context.js";

function makeChunk(
  chunkId: string,
  text: string,
  rank: number,
  metadata: Record<string, unknown> = {},
): RetrievedChunk {
  return {
    rank,
    chunkId,
    score: 1 / (60 + rank),
    documentId: "doc-0001",
    pages: [1],
    blockIds: [`b-${chunkId}`],
    text,
    sectionPath: ["Section"],
    chunkType: "text",
    tableIds: [],
    cellIds: [],
    headerPath: [],
    unit: "",
    scores: { channels: { dense: 0.5 } },
    metadata: { chunkIndex: rank - 1, ...metadata },
  };
}

describe("buildContext", () => {
  it("keeps candidate order and clones admitted chunks without mutating inputs", () => {
    const first = makeChunk("c-first", "First text", 1, { extra: "one" });
    const second = makeChunk("c-second", "Second text", 2);
    const candidates: RetrievedChunk[] = [first, second];
    Object.freeze(candidates);
    for (const candidate of candidates) {
      Object.freeze(candidate);
      Object.freeze(candidate.metadata);
    }

    const snapshot = JSON.stringify(candidates);
    const result = buildContext(candidates);

    expect(result.context.map((chunk) => chunk.chunkId)).toEqual(["c-first", "c-second"]);
    expect(result.context.map((chunk) => chunk.rank)).toEqual([1, 2]);
    expect(result.context[0]).not.toBe(first);
    expect(result.context[0]?.metadata).not.toBe(first.metadata);
    expect(result.context[0]?.metadata).toEqual({ chunkIndex: 0, extra: "one" });
    expect(JSON.stringify(candidates)).toBe(snapshot);
    expect(result.trace).toEqual({
      maxChunks: 10,
      maxChars: 14000,
      admittedChunkIds: ["c-first", "c-second"],
      dropped: {
        empty_text: 0,
        duplicate_chunk: 0,
        duplicate_text: 0,
        chunk_budget: 0,
        char_budget: 0,
      },
      totalChars: first.text.length + second.text.length,
      truncated: false,
    });
  });

  it("drops blank text, duplicate chunk ids, and duplicate normalized text", () => {
    const result = buildContext([
      makeChunk("c-empty", "   \n\t", 1),
      makeChunk("c-one", "Hello   World", 2),
      makeChunk("c-one", "Hello World", 3),
      makeChunk("c-two", "  hello world  ", 4),
      makeChunk("c-three", "Different", 5),
    ]);

    expect(result.context.map((chunk) => chunk.chunkId)).toEqual(["c-one", "c-three"]);
    expect(result.context.map((chunk) => chunk.rank)).toEqual([2, 5]);
    expect(result.trace.admittedChunkIds).toEqual(["c-one", "c-three"]);
    expect(result.trace.dropped).toEqual({
      empty_text: 1,
      duplicate_chunk: 1,
      duplicate_text: 1,
      chunk_budget: 0,
      char_budget: 0,
    });
    expect(result.trace.totalChars).toBe("Hello   World".length + "Different".length);
  });

  it("enforces maxChunks and records the remaining candidates as chunk_budget", () => {
    const result = buildContext(
      [
        makeChunk("c-1", "one", 1),
        makeChunk("c-2", "two", 2),
        makeChunk("c-3", "three", 3),
        makeChunk("c-4", "four", 4),
      ],
      { maxChunks: 2 },
    );

    expect(result.context.map((chunk) => chunk.chunkId)).toEqual(["c-1", "c-2"]);
    expect(result.trace.maxChunks).toBe(2);
    expect(result.trace.dropped).toEqual({
      empty_text: 0,
      duplicate_chunk: 0,
      duplicate_text: 0,
      chunk_budget: 2,
      char_budget: 0,
    });
    expect(result.trace.totalChars).toBe(6);
  });

  it("truncates the first overlong chunk and marks its metadata and trace", () => {
    const original = makeChunk("c-long", "abcdefghij klmnopqrst", 1);
    const result = buildContext([original], { maxChars: 11 });

    expect(result.context).toHaveLength(1);
    expect(result.context[0]?.text).toBe("abcdefghij");
    expect(result.context[0]?.text).toBe(original.text.slice(0, 11).trimEnd());
    expect(result.context[0]?.metadata).toEqual({ chunkIndex: 0, truncated: true });
    expect(original.metadata).toEqual({ chunkIndex: 0 });
    expect(original.text).toBe("abcdefghij klmnopqrst");
    expect(result.trace.truncated).toBe(true);
    expect(result.trace.totalChars).toBe(result.context[0]?.text.length);
  });

  it("skips later overlong chunks as char_budget and continues with shorter ones", () => {
    const result = buildContext(
      [
        makeChunk("c-1", "short", 1),
        makeChunk("c-2", "this text is definitely too long", 2),
        makeChunk("c-3", "ok", 3),
        makeChunk("c-4", "final too long", 4),
      ],
      { maxChars: 10 },
    );

    expect(result.context.map((chunk) => chunk.chunkId)).toEqual(["c-1", "c-3"]);
    expect(result.context.map((chunk) => chunk.text)).toEqual(["short", "ok"]);
    expect(result.trace.dropped).toEqual({
      empty_text: 0,
      duplicate_chunk: 0,
      duplicate_text: 0,
      chunk_budget: 0,
      char_budget: 2,
    });
    expect(result.trace.truncated).toBe(false);
    expect(result.trace.totalChars).toBe(7);
  });

  it("returns an empty result for no candidates", () => {
    const result = buildContext([]);
    expect(result.context).toEqual([]);
    expect(result.trace.admittedChunkIds).toEqual([]);
    expect(result.trace.totalChars).toBe(0);
    expect(result.trace.truncated).toBe(false);
  });

  it("rejects invalid maxChunks and maxChars", () => {
    const candidates = [makeChunk("c-1", "text", 1)];
    for (const maxChunks of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildContext(candidates, { maxChunks })).toThrow(InvalidArgumentError);
    }
    for (const maxChars of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => buildContext(candidates, { maxChars })).toThrow(InvalidArgumentError);
    }
  });
});
