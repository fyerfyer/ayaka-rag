import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VectorStoreError } from "../../../src/errors.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import type { IngestionEngine } from "../../../src/ingestion/engine.js";
import { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { Db } from "../../../src/storage/sqlite.js";
import { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createIngestionEngineHarness,
  makeTextBlock,
  textResult,
} from "./ingestion-engine-helpers.js";

const harness = createIngestionEngineHarness();
const { makeEngine, writeInput, makeProcessor, makeProcessOutcome, makeProcessContext } = harness;

let db: Db;
let store: EvidenceStore;
let parser: FakeParser;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let engine: IngestionEngine;

describe("IngestionEngine", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    db = ctx.db;
    store = ctx.store;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    engine = ctx.engine;
  });

  afterEach(() => harness.cleanup());

  it("ensures the collection once per addDocuments job and re-verifies on a new job", async () => {
    const first = writeInput("ensure-a.pdf", "ensure-a-bytes");
    const second = writeInput("ensure-b.pdf", "ensure-b-bytes");
    const third = writeInput("ensure-c.pdf", "ensure-c-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `content ${source.filename}`)],
      });

    const firstReport = await engine.addDocuments([first, second]);
    expect(firstReport.ingested).toBe(2);
    expect(vectorStore.calls.ensureCollection).toEqual([
      { name: "fake_chunks", dimension: 4, distance: "cosine" },
    ]);
    expect(vectorStore.calls.upsert).toHaveLength(2);

    const secondReport = await engine.addDocuments(third);
    expect(secondReport.ingested).toBe(1);
    expect(vectorStore.calls.ensureCollection).toHaveLength(2);
    expect(vectorStore.calls.ensureCollection[1]).toEqual({
      name: "fake_chunks",
      dimension: 4,
      distance: "cosine",
    });
  });

  it("keeps per-job ensureCollection dedupe stable when a custom store fills collection during ensure", async () => {
    const first = writeInput("ensure-null-a.pdf", "ensure-null-a-bytes");
    const second = writeInput("ensure-null-b.pdf", "ensure-null-b-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `content ${source.filename}`)],
      });
    const nullCollectionStore = new FakeVectorStore({ collection: null });
    const nullCollectionEngine = makeEngine({ vectorStore: nullCollectionStore });

    const report = await nullCollectionEngine.addDocuments([first, second]);

    expect(report.ingested).toBe(2);
    expect(nullCollectionStore.calls.ensureCollection).toEqual([
      { name: "fake-vector", dimension: 4, distance: "cosine" },
    ]);
    expect(nullCollectionStore.collection).toBe("fake-vector");
  });

  it("fails the job on ensureCollection errors without poisoning later jobs", async () => {
    const file = writeInput("ensure-fail.pdf", "ensure-fail-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "ensure failure content")],
      });
    const failure = new VectorStoreError("ensure failed", {
      code: "unavailable",
      retryable: true,
    });
    vectorStore.ensureCollectionError = failure;

    await expect(engine.addDocuments(file)).rejects.toBe(failure);
    expect(vectorStore.calls.ensureCollection).toHaveLength(1);
    expect(vectorStore.calls.upsert).toHaveLength(0);
    expect(vectorStore.points.size).toBe(0);
    expect(store.counts().documents).toBe(0);
    expect(store.getManifest()).toBeNull();

    vectorStore.ensureCollectionError = null;
    const recovered = await engine.addDocuments(file);
    expect(recovered.ingested).toBe(1);
    expect(vectorStore.calls.ensureCollection).toHaveLength(2);
  });

  it("caches ensureCollection successes per job context, retries failures, and keys by dimension", async () => {
    const processor = makeProcessor();
    const ensuredCollections = new Map<string, true>();
    const context = makeProcessContext(ensuredCollections);
    const makeOutcome = (filename: string, content: string) =>
      makeProcessOutcome(filename, content, (source) =>
        textResult(source, {
          blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `${filename} body`)],
        }),
      );
    const a = makeOutcome("a.pdf", "a-bytes");
    const b = makeOutcome("b.pdf", "b-bytes");
    const failure = new VectorStoreError("ensure failed", {
      code: "unavailable",
      retryable: true,
    });
    vectorStore.ensureCollectionError = failure;

    await expect(processor.process(a.ref, a, context)).rejects.toBe(failure);
    expect(vectorStore.calls.ensureCollection).toHaveLength(1);
    expect(vectorStore.calls.upsert).toHaveLength(0);
    expect(ensuredCollections.size).toBe(0);

    vectorStore.ensureCollectionError = null;
    await expect(processor.process(a.ref, a, context)).resolves.toMatchObject({
      status: "ingested",
    });
    expect(vectorStore.calls.ensureCollection).toHaveLength(2);
    expect(ensuredCollections.size).toBe(1);
    await expect(processor.process(b.ref, b, context)).resolves.toMatchObject({
      status: "ingested",
    });
    expect(vectorStore.calls.ensureCollection).toHaveLength(2);

    const manifest = store.getManifest();
    if (manifest === null) throw new Error("expected manifest");
    store.setManifest({
      ...manifest,
      embedding: { ...manifest.embedding, dimension: 8 },
    });
    embedder.dimension = 8;
    const c = makeOutcome("c.pdf", "c-bytes");
    await expect(processor.process(c.ref, c, context)).resolves.toMatchObject({
      status: "ingested",
    });
    expect(vectorStore.calls.ensureCollection).toHaveLength(3);
    expect(vectorStore.calls.ensureCollection.at(-1)).toEqual({
      name: "fake_chunks",
      dimension: 8,
      distance: "cosine",
    });
    expect(ensuredCollections.size).toBe(2);
    const d = makeOutcome("d.pdf", "d-bytes");
    await expect(processor.process(d.ref, d, context)).resolves.toMatchObject({
      status: "ingested",
    });
    expect(vectorStore.calls.ensureCollection).toHaveLength(3);
  });

  it("marks intermediate upserts wait:false and the final batch wait:true for loop and leftover flushes", async () => {
    let chunkCount = 5;
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          Array.from({ length: chunkCount }, (_, index) =>
            makeTextBlock(documentId, 1, index, `wait text ${source.filename} ${index}`, [
              `S${index}`,
            ]),
          ),
      });
    const batchEngine = makeEngine({ embedBatchSize: 2, upsertBatchSize: 2 });

    const leftoverFile = writeInput("wait-leftover.pdf", "wait-leftover-bytes");
    const leftoverReport = await batchEngine.addDocuments(leftoverFile);
    expect(leftoverReport.ingested).toBe(1);
    expect(vectorStore.calls.upsert.map((batch) => batch.length)).toEqual([2, 2, 1]);
    expect(vectorStore.calls.upsertOptions.map((options) => options?.wait)).toEqual([
      false,
      false,
      true,
    ]);

    vectorStore.resetCalls();
    chunkCount = 4;
    const loopFile = writeInput("wait-loop.pdf", "wait-loop-bytes");
    const loopReport = await batchEngine.addDocuments(loopFile);
    expect(loopReport.ingested).toBe(1);
    expect(vectorStore.calls.upsert.map((batch) => batch.length)).toEqual([2, 2]);
    expect(vectorStore.calls.upsertOptions.map((options) => options?.wait)).toEqual([false, true]);
  });

  it("uses the final wait:true upsert as a visibility barrier before search", async () => {
    const file = writeInput("visibility.pdf", "visibility-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          Array.from({ length: 5 }, (_, index) =>
            makeTextBlock(documentId, 1, index, `visibility batch text ${index}`, [`S${index}`]),
          ),
      });
    const visibilityStore = new FakeVectorStore({ requireWaitForVisibility: true });
    const visibilityEmbedder = new FakeEmbedder({ dimension: 4 });
    const visibilityEngine = makeEngine({
      embedBatchSize: 2,
      upsertBatchSize: 2,
      vectorStore: visibilityStore,
      embedder: visibilityEmbedder,
    });

    const report = await visibilityEngine.addDocuments(file);
    expect(report.ingested).toBe(1);
    expect(visibilityStore.calls.upsertOptions.map((options) => options?.wait)).toEqual([
      false,
      false,
      true,
    ]);
    expect(visibilityStore.points.size).toBe(5);
    expect(visibilityStore.pendingPoints.size).toBe(0);

    const pipeline = new RetrievalPipeline({
      store,
      lexical: new LexicalIndex(db, { stopwords: new Set() }),
      vectorStore: visibilityStore,
      embedder: visibilityEmbedder,
      embeddingModel: "fake-embed",
      embeddingNormalize: true,
      chunkingHash: getChunkingHash(),
      defaultTopK: 5,
      defaultMaxContextChars: 14_000,
    });
    const result = await pipeline.search("visibility");
    expect(result.hits.length).toBeGreaterThan(0);
  });
});
