import { describe, expect, it } from "vitest";
import { type RankedItem, reciprocalRankFusion } from "../../src/retrieval/fusion.js";

describe("reciprocalRankFusion", () => {
  it("computes weighted reciprocal rank sums with k=60 by default", () => {
    const fused = reciprocalRankFusion({
      dense: [
        { chunkId: "a", score: 0.9 },
        { chunkId: "b", score: 0.5 },
      ],
      lexical: [{ chunkId: "b", score: 4.2 }],
    });

    expect(fused.map((hit) => hit.chunkId)).toEqual(["b", "a"]);
    expect(fused[0]).toEqual({
      chunkId: "b",
      score: 1 / 62 + 1 / 61,
      stageScores: { dense: 0.5, lexical: 4.2 },
      stageRanks: { dense: 2, lexical: 1 },
      metadata: {},
    });
    expect(fused[1]).toEqual({
      chunkId: "a",
      score: 1 / 61,
      stageScores: { dense: 0.9 },
      stageRanks: { dense: 1 },
      metadata: {},
    });
  });

  it("supports custom k and weights and skips zero-weight stages", () => {
    const fused = reciprocalRankFusion(
      {
        dense: [{ chunkId: "a", score: 1 }],
        lexical: [
          { chunkId: "a", score: 2 },
          { chunkId: "b", score: 3 },
        ],
      },
      { k: 10, weights: { dense: 2, lexical: 0 } },
    );

    expect(fused).toEqual([
      {
        chunkId: "a",
        score: 2 / 11,
        stageScores: { dense: 1 },
        stageRanks: { dense: 1 },
        metadata: {},
      },
    ]);
  });

  it("merges metadata in stage order without mutating inputs", () => {
    const denseMetadata = Object.freeze({ source: "dense", shared: "dense" });
    const lexicalMetadata = Object.freeze({ shared: "lexical", extra: 2 });
    const dense: RankedItem[] = [{ chunkId: "a", score: 1, metadata: denseMetadata }];
    const lexical: RankedItem[] = [{ chunkId: "a", score: 2, metadata: lexicalMetadata }];
    Object.freeze(dense);
    Object.freeze(lexical);
    for (const item of [...dense, ...lexical]) Object.freeze(item);
    const lists: Record<string, RankedItem[]> = { dense, lexical };
    Object.freeze(lists);

    const fused = reciprocalRankFusion(lists);
    expect(fused[0]?.metadata).toEqual({
      source: "dense",
      shared: "lexical",
      extra: 2,
    });
    expect(fused[0]?.metadata).not.toBe(denseMetadata);
    expect(dense[0]?.metadata).toBe(denseMetadata);
    expect(lexical[0]?.metadata).toBe(lexicalMetadata);
  });

  it("breaks score ties by dense rank and then chunkId lexicographically", () => {
    const tieByDense = reciprocalRankFusion({
      dense: [
        { chunkId: "a", score: 1 },
        { chunkId: "b", score: 1 },
      ],
      lexical: [
        { chunkId: "b", score: 1 },
        { chunkId: "a", score: 1 },
      ],
    });
    expect(tieByDense[0]?.score).toBeCloseTo(tieByDense[1]?.score ?? 0, 12);
    expect(tieByDense.map((hit) => hit.chunkId)).toEqual(["a", "b"]);

    const tieByChunkId = reciprocalRankFusion({
      lexical: [
        { chunkId: "b", score: 1 },
        { chunkId: "a", score: 1 },
      ],
      exact_lexical: [
        { chunkId: "a", score: 1 },
        { chunkId: "b", score: 1 },
      ],
    });
    expect(tieByChunkId[0]?.score).toBeCloseTo(tieByChunkId[1]?.score ?? 0, 12);
    expect(tieByChunkId.map((hit) => hit.chunkId)).toEqual(["a", "b"]);
  });

  it("returns an empty list when all lists are empty or omitted", () => {
    expect(reciprocalRankFusion({})).toEqual([]);
    expect(reciprocalRankFusion({ dense: [], lexical: [] })).toEqual([]);
  });
});
