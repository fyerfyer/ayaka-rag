import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SearchOptions } from "../../../src/contracts/retrieval.js";
import { EmbeddingError, IndexNotReadyError, InvalidArgumentError } from "../../../src/errors.js";
import type { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { Db } from "../../../src/storage/sqlite.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createRetrievalPipelineHarness,
  expectRejection,
  makeDocument,
} from "./retrieval-pipeline-helpers.js";

const harness = createRetrievalPipelineHarness();
const { makePipeline, commitDoc, seedReadyIndex } = harness;

let db: Db;
let store: EvidenceStore;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let pipeline: RetrievalPipeline;

describe("RetrievalPipeline", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    db = ctx.db;
    store = ctx.store;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    pipeline = ctx.pipeline;
  });

  afterEach(() => harness.cleanup());

  it("validates arguments before any embedder or vector calls", async () => {
    const cases: Array<[string, SearchOptions | undefined]> = [
      ["", undefined],
      ["   ", undefined],
      ["alpha", { topK: 0 }],
      ["alpha", { topK: -1 }],
      ["alpha", { topK: 1.5 }],
      ["alpha", { topK: 101 }],
      ["alpha", { topK: Number.NaN }],
      ["alpha", { maxContextChars: 0 }],
      ["alpha", { maxContextChars: -1 }],
      ["alpha", { maxContextChars: 2.5 }],
      ["alpha", { maxContextChars: Number.NaN }],
      ["alpha", { filters: null as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: [] as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { unknown: [] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { documentIds: "doc" } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { documentIds: [1] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: [0] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: [-1] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: [1.5] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { pages: ["1"] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { chunkTypes: [1] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { excludeChunkTypes: [null] } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { chunkTypes: ["bogus"] } as unknown as SearchOptions["filters"] }],
      [
        "alpha",
        { filters: { excludeChunkTypes: ["table_bogus"] } as unknown as SearchOptions["filters"] },
      ],
      [
        "alpha",
        { filters: { chunkTypes: ["text", "unknown"] } as unknown as SearchOptions["filters"] },
      ],
      ["alpha", { filters: { metadata: {} } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { metadata: null } as unknown as SearchOptions["filters"] }],
      ["alpha", { filters: { metadata: [] } as unknown as SearchOptions["filters"] }],
      [
        "alpha",
        { filters: { metadata: { nested: { a: 1 } } } as unknown as SearchOptions["filters"] },
      ],
      ["alpha", { filters: { metadata: { list: [1] } } as unknown as SearchOptions["filters"] }],
      [
        "alpha",
        { filters: { metadata: { nan: Number.NaN } } as unknown as SearchOptions["filters"] },
      ],
      [
        "alpha",
        {
          filters: {
            metadata: { inf: Number.POSITIVE_INFINITY },
          } as unknown as SearchOptions["filters"],
        },
      ],
      [
        "alpha",
        { filters: { metadata: { "bad key": "x" } } as unknown as SearchOptions["filters"] },
      ],
      [
        "alpha",
        {
          filters: {
            metadata: JSON.parse('{"__proto__":"x"}') as Record<string, string>,
          } as unknown as SearchOptions["filters"],
        },
      ],
      [
        "alpha",
        {
          filters: {
            metadata: { long: "x".repeat(1001) },
          } as unknown as SearchOptions["filters"],
        },
      ],
    ];

    for (const [query, options] of cases) {
      await expectRejection(
        pipeline.search(query, options),
        InvalidArgumentError,
        "invalid_argument",
      );
    }
    await expectRejection(
      pipeline.search(null as unknown as string),
      InvalidArgumentError,
      "invalid_argument",
    );
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
    expect(vectorStore.calls.search).toEqual([]);
    expect(vectorStore.calls.upsert).toEqual([]);
  });

  it("throws IndexNotReadyError index_missing when manifest is absent or chunks are empty", async () => {
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_missing");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);

    const doc = makeDocument("doc-ffffffffffffffff", "Empty");
    await commitDoc(doc, []);
    vectorStore.resetCalls();
    embedder.resetCalls();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_missing");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
  });

  it("throws IndexNotReadyError index_stale for stale chunk, corpus, or dense text hashes", async () => {
    const { doc1Chunks } = await seedReadyIndex();
    db.prepare("UPDATE chunks SET content_hash = ? WHERE id = ?").run(
      "tampered-hash",
      doc1Chunks[0]?.id,
    );
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);

    // Restore the canonical hash so only dense text hash drift remains.
    const originalHash = doc1Chunks[0]?.contentHash;
    if (originalHash === undefined) throw new Error("expected chunk");
    db.prepare("UPDATE chunks SET content_hash = ?, embedding_text = ? WHERE id = ?").run(
      originalHash,
      "changed embedding text",
      doc1Chunks[0]?.id,
    );
    vectorStore.resetCalls();
    embedder.resetCalls();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
    expect(embedder.calls).toEqual([]);
  });

  it("throws IndexNotReadyError index_stale for configuration and manifest count mismatches", async () => {
    await seedReadyIndex();

    await expectRejection(
      makePipeline({ embeddingModel: "other-model" }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ embeddingNormalize: false }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ embeddingMaxInputChars: 500 }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ embeddingQueryPrefix: "query: " }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ embeddingDocumentPrefix: "passage: " }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );
    await expectRejection(
      makePipeline({ chunkingHash: "other-chunking" }).search("alpha"),
      IndexNotReadyError,
      "index_stale",
    );

    const manifest = store.getManifest();
    if (manifest === null) throw new Error("expected manifest");
    store.setManifest({
      ...manifest,
      counts: { ...manifest.counts, chunks: manifest.counts.chunks + 1 },
    });
    embedder.resetCalls();
    vectorStore.resetCalls();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
  });

  it("throws IndexNotReadyError projection_missing when lexical FTS rows are stale", async () => {
    await seedReadyIndex();
    db.prepare("DELETE FROM chunks_fts_word").run();
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "projection_missing");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
  });

  it("throws IndexNotReadyError index_stale when a vector hit references a missing canonical chunk", async () => {
    await seedReadyIndex();
    const chunkCount = store.counts().chunks;
    vectorStore.clear();
    await vectorStore.upsert(
      Array.from({ length: chunkCount }, (_, index) => {
        const chunkId = `c-orphan-0000${index}`;
        const vectorHash = `orphan-hash-${index}`;
        return {
          documentId: "doc-missing",
          chunkId,
          vectorHash,
          vector: [1, 0, 0, 0],
          payload: {
            documentId: "doc-missing",
            chunkId,
            vectorHash,
            chunkType: "text",
            pages: [1],
            chunkIndex: index,
            sectionPath: [],
            blockIds: [],
            tableId: null,
            rowIndex: null,
            cellIds: [],
            headerPath: [],
            unit: "",
          },
        };
      }),
    );
    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "index_stale");
  });

  it("ignores dense hits whose vectorHash does not match canonical evidence", async () => {
    const { doc1Chunks } = await seedReadyIndex();
    const chunkCount = store.counts().chunks;
    const allChunks = store.getChunks();
    vectorStore.clear();
    await vectorStore.upsert(
      allChunks.map((chunk, index) => ({
        documentId: chunk.documentId,
        chunkId: chunk.id,
        vectorHash: `stale-hash-${index}`,
        vector: [1, 0, 0, 0],
        payload: {
          documentId: chunk.documentId,
          chunkId: chunk.id,
          vectorHash: `stale-hash-${index}`,
          chunkType: chunk.chunkType,
          pages: [chunk.pageStart],
          chunkIndex: chunk.chunkIndex,
          sectionPath: [...chunk.sectionPath],
          blockIds: [...chunk.blockIds],
          tableId: null,
          rowIndex: null,
          cellIds: [],
          headerPath: [],
          unit: "",
        },
      })),
    );
    expect(vectorStore.calls.search).toHaveLength(0);
    const result = await pipeline.search("alpha", { topK: chunkCount });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.map((hit) => hit.citation.chunkId)).toContain(doc1Chunks[0]?.id);
    expect(result.hits.every((hit) => hit.scores?.channels?.dense === undefined)).toBe(true);
  });

  it("throws IndexNotReadyError vector_count_mismatch when vector store count differs", async () => {
    await seedReadyIndex();
    await vectorStore.upsert([
      {
        documentId: "doc-extra",
        chunkId: "c-extra",
        vectorHash: "unknown-hash",
        vector: [0, 0, 0, 1],
        payload: {
          documentId: "doc-extra",
          chunkId: "c-extra",
          vectorHash: "unknown-hash",
          chunkType: "text",
          pages: [1],
          chunkIndex: 0,
          sectionPath: [],
          blockIds: [],
          tableId: null,
          rowIndex: null,
          cellIds: [],
          headerPath: [],
          unit: "",
        },
      },
    ]);
    vectorStore.resetCalls();
    embedder.resetCalls();

    await expectRejection(pipeline.search("alpha"), IndexNotReadyError, "vector_count_mismatch");
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(1);
    expect(vectorStore.calls.search).toEqual([]);
  });

  it("throws IndexNotReadyError embedding_dimension_mismatch for wrong dimension", async () => {
    await seedReadyIndex();
    embedder.response = () => [[1, 2]];
    await expectRejection(
      pipeline.search("alpha"),
      IndexNotReadyError,
      "embedding_dimension_mismatch",
    );
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.calls.search).toEqual([]);
  });

  it("throws EmbeddingError invalid_response for malformed embedder output and propagates embedder errors", async () => {
    await seedReadyIndex();
    const invalidResponses: Array<() => unknown> = [
      () => [],
      () => [
        [1, 2, 3, 4],
        [5, 6, 7, 8],
      ],
      () => [[1, "x", 3, 4]],
      () => [[1, Number.NaN, 3, 4]],
      () => [[1, 2, 3, 4, 5]],
    ];
    // The last response has the wrong dimension and must be checked separately below.
    for (const response of invalidResponses.slice(0, 4)) {
      embedder.response = response as unknown as FakeEmbedder["response"];
      vectorStore.resetCalls();
      embedder.resetCalls();
      await expectRejection(pipeline.search("alpha"), EmbeddingError, "invalid_response");
      expect(vectorStore.calls.search).toEqual([]);
    }

    const wrongDimension = invalidResponses[4];
    if (wrongDimension !== undefined) {
      embedder.response = wrongDimension as unknown as FakeEmbedder["response"];
      vectorStore.resetCalls();
      embedder.resetCalls();
      await expectRejection(
        pipeline.search("alpha"),
        IndexNotReadyError,
        "embedding_dimension_mismatch",
      );
    }

    const thrown = new EmbeddingError("endpoint unavailable", {
      code: "network_error",
      retryable: true,
    });
    embedder.response = null;
    embedder.error = thrown;
    vectorStore.resetCalls();
    embedder.resetCalls();
    const caught = await expectRejection(pipeline.search("alpha"), EmbeddingError, "network_error");
    expect(caught).toBe(thrown);
    expect(vectorStore.calls.search).toEqual([]);
  });
});
