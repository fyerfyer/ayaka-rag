import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DEFAULTS,
  PROJECTION_CONFIG,
  PROJECTION_VERSION,
} from "../../src/config/index.js";
import { IndexNotReadyError } from "../../src/errors.js";
import type { IndexManifest } from "../../src/models.js";
import { assertIndexCompatible, indexCompatibilityIssues } from "../../src/storage/index-compat.js";

function manifest(overrides: Partial<IndexManifest> = {}): IndexManifest {
  return {
    manifestVersion: 1,
    indexVersion: "index-v1",
    corpusHash: "corpus",
    chunkHash: "chunk",
    denseTextHash: "dense",
    chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
    chunkingHash: "chunking-hash",
    embedding: { model: "embed-model", normalize: true, dimension: 4 },
    vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
    lexical: {
      backend: "fts5_word_bm25",
      tokenizer: "porter unicode61",
      k1: 1.2,
      b: 0.75,
    },
    counts: { documents: 1, chunks: 2 },
    projections: PROJECTION_CONFIG,
    builtAt: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

const matchingInput = {
  embeddingModel: "embed-model",
  embeddingNormalize: true,
  embeddingMaxInputChars: EMBEDDING_DEFAULTS.maxInputChars,
  embeddingQueryPrefix: "",
  embeddingDocumentPrefix: "",
  embeddingDimension: 4,
  chunkingHash: "chunking-hash",
  projectionVersion: PROJECTION_VERSION,
  projections: PROJECTION_CONFIG,
  vectorStore: { name: "qdrant", collection: "ayaka_chunks" },
};

describe("index compatibility", () => {
  it("returns no issues for a matching manifest", () => {
    expect(indexCompatibilityIssues(manifest(), matchingInput)).toEqual([]);
    expect(() => assertIndexCompatible(manifest(), matchingInput)).not.toThrow();
    expect(
      indexCompatibilityIssues(manifest(), { ...matchingInput, requirePositiveDimension: true }),
    ).toEqual([]);
  });

  it("rejects manifests with the previous projection version 2", () => {
    const legacy = manifest({
      projections: { ...PROJECTION_CONFIG, version: "2" },
    });
    const issues = indexCompatibilityIssues(legacy, matchingInput);
    expect(issues).toEqual([
      expect.objectContaining({
        code: "index_stale",
        message: expect.stringContaining("projection version"),
      }),
    ]);
    expect(() => assertIndexCompatible(legacy, matchingInput)).toThrow(IndexNotReadyError);
  });

  it("rejects a non-positive manifest dimension when chunks are expected", () => {
    const invalidDimension = manifest({
      embedding: { model: "embed-model", normalize: true, dimension: 0 },
    });
    const issues = indexCompatibilityIssues(invalidDimension, {
      ...matchingInput,
      embeddingDimension: undefined,
      requirePositiveDimension: true,
    });
    expect(issues).toEqual([
      { code: "index_stale", message: "manifest embedding dimension is invalid" },
    ]);
  });

  it("reports model, normalize, maxInputChars, prefixes, dimension, vectorStore, chunking, and lexical mismatches", () => {
    const mismatches = [
      { ...matchingInput, embeddingModel: "other-model" },
      { ...matchingInput, embeddingNormalize: false },
      { ...matchingInput, embeddingMaxInputChars: 500 },
      { ...matchingInput, embeddingQueryPrefix: "query: " },
      { ...matchingInput, embeddingDocumentPrefix: "passage: " },
      { ...matchingInput, embeddingDimension: 8 },
      { ...matchingInput, vectorStore: { name: "other", collection: "other" } },
      { ...matchingInput, chunkingHash: "other-chunking" },
    ];
    for (const input of mismatches) {
      const issues = indexCompatibilityIssues(manifest(), input);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.every((issue) => issue.code === "index_stale")).toBe(true);
      expect(() => assertIndexCompatible(manifest(), input)).toThrow(IndexNotReadyError);
    }
    const badLexical = {
      ...manifest(),
      lexical: {
        ...manifest().lexical,
        k1: 2,
      },
    } as unknown as IndexManifest;
    expect(indexCompatibilityIssues(badLexical, matchingInput)).toEqual([
      expect.objectContaining({ code: "index_stale" }),
    ]);
  });

  it("treats legacy manifests without embedding limit/prefix fields as defaults and matches explicit values", () => {
    const legacy = manifest();
    expect(legacy.embedding).toEqual({ model: "embed-model", normalize: true, dimension: 4 });
    expect(indexCompatibilityIssues(legacy, matchingInput)).toEqual([]);

    const explicit = manifest({
      embedding: {
        model: "embed-model",
        normalize: true,
        dimension: 4,
        maxInputChars: 500,
        queryPrefix: "query: ",
        documentPrefix: "passage: ",
      },
    });
    const explicitInput = {
      ...matchingInput,
      embeddingMaxInputChars: 500,
      embeddingQueryPrefix: "query: ",
      embeddingDocumentPrefix: "passage: ",
    };
    expect(indexCompatibilityIssues(explicit, explicitInput)).toEqual([]);
    expect(indexCompatibilityIssues(legacy, explicitInput)).toEqual([
      expect.objectContaining({
        code: "index_stale",
        message: expect.stringContaining("maxInputChars"),
      }),
      expect.objectContaining({
        code: "index_stale",
        message: expect.stringContaining("queryPrefix"),
      }),
      expect.objectContaining({
        code: "index_stale",
        message: expect.stringContaining("documentPrefix"),
      }),
    ]);
    expect(() => assertIndexCompatible(legacy, explicitInput)).toThrow(IndexNotReadyError);
  });
});
