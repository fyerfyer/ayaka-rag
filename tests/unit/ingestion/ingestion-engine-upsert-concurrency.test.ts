import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { VectorRecord, VectorStore } from "../../../src/adapters.js";
import { makeChunkId, makeDocumentId, sha256Hex } from "../../../src/domain/ids.js";
import type { IngestEvent } from "../../../src/domain/ingest.js";
import { EmbeddingError, IngestCancelledError, VectorStoreError } from "../../../src/errors.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createIngestionEngineHarness,
  makeTextBlock,
  requireString,
  textResult,
} from "./ingestion-engine-helpers.js";

const harness = createIngestionEngineHarness();
const { makeEngine, writeInput } = harness;

let store: EvidenceStore;
let parser: FakeParser;
let embedder: FakeEmbedder;

describe("IngestionEngine", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    store = ctx.store;
    parser = ctx.parser;
    embedder = ctx.embedder;
  });

  afterEach(() => harness.cleanup());

  it("overlaps the next embedding batch with one in-flight upsert while preserving order", async () => {
    const file = writeInput("overlap.pdf", "overlap-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          Array.from({ length: 6 }, (_, index) =>
            makeTextBlock(documentId, 1, index, `overlap chunk ${index}`, [`S${index}`]),
          ),
      });
    const timeline: string[] = [];
    const gates: Array<() => void> = [];
    class GatedStore extends FakeVectorStore {
      activeUpserts = 0;
      maxConcurrentUpserts = 0;
      private batchIndex = 0;

      override async upsert(
        records: Parameters<FakeVectorStore["upsert"]>[0],
        options?: Parameters<FakeVectorStore["upsert"]>[1],
      ) {
        const wait = options?.wait ?? true;
        const batch = this.batchIndex;
        this.batchIndex += 1;
        this.activeUpserts += 1;
        this.maxConcurrentUpserts = Math.max(this.maxConcurrentUpserts, this.activeUpserts);
        timeline.push(`upsert:start:${batch}:${records.length}:wait=${wait}`);
        try {
          if (!wait) {
            await new Promise<void>((resolve) => {
              gates.push(resolve);
            });
          }
          await super.upsert(records, options);
        } finally {
          this.activeUpserts -= 1;
        }
        timeline.push(`upsert:end:${batch}`);
      }

      releaseNext(): void {
        const release = gates.shift();
        release?.();
      }
    }
    const gatedStore = new GatedStore();
    let embedCall = 0;
    const trackingEmbedder = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        const call = embedCall;
        embedCall += 1;
        timeline.push(`embed:start:${call}:${texts.length}`);
        const vectors = await embedder.embedDocuments(texts, options);
        timeline.push(`embed:end:${call}`);
        if (call > 0) gatedStore.releaseNext();
        return vectors;
      },
    };
    const overlapEngine = makeEngine({
      embedBatchSize: 2,
      upsertBatchSize: 2,
      vectorStore: gatedStore,
      embedder: trackingEmbedder,
    });
    const events: IngestEvent[] = [];

    const report = await overlapEngine.addDocuments(file, {
      progress: (event) => events.push(event),
    });
    const documentId = requireString(report.items[0]?.documentId, "documentId");
    expect(report.ingested).toBe(1);
    expect(gatedStore.maxConcurrentUpserts).toBe(1);
    expect(gatedStore.calls.ensureCollection).toHaveLength(1);
    expect(gatedStore.calls.upsert.map((batch) => batch.length)).toEqual([2, 2, 2]);
    expect(gatedStore.calls.upsertOptions.map((options) => options?.wait)).toEqual([
      false,
      false,
      true,
    ]);
    expect(gatedStore.calls.upsert.flat().map((record) => record.chunkId)).toEqual(
      Array.from({ length: 6 }, (_, index) => makeChunkId(documentId, index)),
    );

    const firstUpsertStart = timeline.indexOf("upsert:start:0:2:wait=false");
    const secondEmbedStart = timeline.indexOf("embed:start:1:2");
    const firstUpsertEnd = timeline.indexOf("upsert:end:0");
    const secondUpsertStart = timeline.indexOf("upsert:start:1:2:wait=false");
    const thirdEmbedStart = timeline.indexOf("embed:start:2:2");
    const secondUpsertEnd = timeline.indexOf("upsert:end:1");
    const finalUpsertStart = timeline.indexOf("upsert:start:2:2:wait=true");
    expect(firstUpsertStart).toBeGreaterThan(-1);
    expect(secondEmbedStart).toBeGreaterThan(firstUpsertStart);
    expect(firstUpsertEnd).toBeGreaterThan(secondEmbedStart);
    expect(secondUpsertStart).toBeGreaterThan(firstUpsertEnd);
    expect(thirdEmbedStart).toBeGreaterThan(secondUpsertStart);
    expect(secondUpsertEnd).toBeGreaterThan(thirdEmbedStart);
    expect(finalUpsertStart).toBeGreaterThan(secondUpsertEnd);

    const progress = events.filter(
      (event): event is Extract<IngestEvent, { type: "progress" }> => event.type === "progress",
    );
    expect(
      progress.filter((event) => event.stage === "embed").map((event) => event.completed),
    ).toEqual([2, 4, 6]);
    expect(
      progress.filter((event) => event.stage === "upsert").map((event) => event.completed),
    ).toEqual([2, 4, 6]);
  });

  it("settles an in-flight upsert before cleanup and reports cleanup failures on embed errors", async () => {
    const file = writeInput("inflight-fail.pdf", "inflight-fail-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first inflight chunk", ["S0"]),
          makeTextBlock(documentId, 1, 1, "second inflight chunk", ["S1"]),
        ],
      });
    const timeline: string[] = [];
    let releaseGate: (() => void) | null = null;
    class GatedFailureStore extends FakeVectorStore {
      override async upsert(
        records: Parameters<FakeVectorStore["upsert"]>[0],
        options?: Parameters<FakeVectorStore["upsert"]>[1],
      ) {
        timeline.push("upsert:start");
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        await super.upsert(records, options);
        timeline.push("upsert:end");
      }

      override async delete(refs: Parameters<FakeVectorStore["delete"]>[0]) {
        timeline.push("delete");
        await super.delete(refs);
      }
    }
    const gatedStore = new GatedFailureStore();
    let embedCalls = 0;
    const embedFailure = new EmbeddingError("embed failed while upsert in flight", {
      code: "http_error",
      retryable: false,
    });
    const failingEmbedder = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        embedCalls += 1;
        if (embedCalls === 2) {
          setTimeout(() => {
            releaseGate?.();
          }, 5);
          throw embedFailure;
        }
        return await embedder.embedDocuments(texts, options);
      },
    };
    const failingEngine = makeEngine({
      embedBatchSize: 1,
      upsertBatchSize: 1,
      vectorStore: gatedStore,
      embedder: failingEmbedder,
    });

    const error = await failingEngine.addDocuments(file).catch((caught: unknown) => caught);
    expect(error).toBe(embedFailure);
    expect(embedCalls).toBe(2);
    expect(timeline).toEqual(["upsert:start", "upsert:end", "delete"]);
    const documentId = makeDocumentId(sha256Hex(readFileSync(file)));
    expect(gatedStore.calls.delete).toHaveLength(1);
    const deletedRef = gatedStore.calls.delete[0]?.[0];
    expect(deletedRef).toMatchObject({
      documentId,
      chunkId: makeChunkId(documentId, 0),
    });
    expect(deletedRef?.vectorHash).toHaveLength(64);
    expect(gatedStore.points.size).toBe(0);
    expect(store.counts().documents).toBe(0);
    expect(store.getManifest()).toBeNull();

    const cleanupTimeline: string[] = [];
    let cleanupRelease: (() => void) | null = null;
    class FailingCleanupStore extends FakeVectorStore {
      override async upsert(
        records: Parameters<FakeVectorStore["upsert"]>[0],
        options?: Parameters<FakeVectorStore["upsert"]>[1],
      ) {
        cleanupTimeline.push("upsert:start");
        await new Promise<void>((resolve) => {
          cleanupRelease = resolve;
        });
        await super.upsert(records, options);
        cleanupTimeline.push("upsert:end");
      }

      override async delete(refs: Parameters<FakeVectorStore["delete"]>[0]): Promise<void> {
        cleanupTimeline.push(`delete-failed:${refs.length}`);
        throw new Error("cleanup delete failed");
      }
    }
    const failingCleanupStore = new FailingCleanupStore();
    let cleanupEmbedCalls = 0;
    const cleanupEmbedder = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        cleanupEmbedCalls += 1;
        if (cleanupEmbedCalls === 2) {
          setTimeout(() => {
            cleanupRelease?.();
          }, 5);
          throw embedFailure;
        }
        return await embedder.embedDocuments(texts, options);
      },
    };
    const cleanupEngine = makeEngine({
      embedBatchSize: 1,
      upsertBatchSize: 1,
      vectorStore: failingCleanupStore,
      embedder: cleanupEmbedder,
    });
    const cleanupError = await cleanupEngine
      .addDocuments(writeInput("inflight-cleanup-fail.pdf", "inflight-cleanup-fail-bytes"))
      .catch((caught: unknown) => caught);
    expect(cleanupError).toBeInstanceOf(VectorStoreError);
    if (!(cleanupError instanceof VectorStoreError)) throw new Error("expected VectorStoreError");
    expect(cleanupError.code).toBe("cleanup_failed");
    expect(cleanupError.retryable).toBe(false);
    expect(cleanupError.cause).toBe(embedFailure);
    expect(cleanupError.message).toContain("cleanup delete failed");
    expect(cleanupTimeline).toEqual(["upsert:start", "upsert:end", "delete-failed:1"]);
    expect(failingCleanupStore.points.size).toBe(1);
    expect(store.counts().documents).toBe(0);
  });

  it("settles an in-flight upsert before cleanup on cancellation and stops scheduling new batches", async () => {
    const file = writeInput("inflight-cancel.pdf", "inflight-cancel-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first cancel chunk", ["S0"]),
          makeTextBlock(documentId, 1, 1, "second cancel chunk", ["S1"]),
        ],
      });
    const timeline: string[] = [];
    let releaseGate: (() => void) | null = null;
    class GatedCancelStore extends FakeVectorStore {
      override async upsert(
        records: Parameters<FakeVectorStore["upsert"]>[0],
        options?: Parameters<FakeVectorStore["upsert"]>[1],
      ) {
        timeline.push("upsert:start");
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        await super.upsert(records, options);
        timeline.push("upsert:end");
      }

      override async delete(refs: Parameters<FakeVectorStore["delete"]>[0]) {
        timeline.push("delete");
        await super.delete(refs);
      }
    }
    const gatedStore = new GatedCancelStore();
    const controller = new AbortController();
    let embedCalls = 0;
    const cancellingEmbedder = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        embedCalls += 1;
        if (embedCalls === 2) {
          controller.abort("cancel while upsert in flight");
          setTimeout(() => {
            releaseGate?.();
          }, 5);
        }
        return await embedder.embedDocuments(texts, options);
      },
    };
    const cancelEngine = makeEngine({
      embedBatchSize: 1,
      upsertBatchSize: 1,
      vectorStore: gatedStore,
      embedder: cancellingEmbedder,
    });

    const error = await cancelEngine
      .addDocuments(file, { signal: controller.signal })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(IngestCancelledError);
    if (!(error instanceof IngestCancelledError)) throw new Error("expected cancellation");
    expect(error.cause).toBe("cancel while upsert in flight");
    expect(embedCalls).toBe(2);
    expect(gatedStore.calls.upsert).toHaveLength(1);
    expect(gatedStore.calls.upsertOptions.map((options) => options?.wait)).toEqual([false]);
    expect(timeline).toEqual(["upsert:start", "upsert:end", "delete"]);
    const documentId = makeDocumentId(sha256Hex(readFileSync(file)));
    expect(gatedStore.calls.delete).toHaveLength(1);
    expect(gatedStore.calls.delete[0]?.[0]).toMatchObject({
      documentId,
      chunkId: makeChunkId(documentId, 0),
    });
    expect(gatedStore.points.size).toBe(0);
    expect(store.counts().documents).toBe(0);
  });

  it("works with a custom VectorStore whose upsert ignores optional wait options", async () => {
    const file = writeInput("custom-store.pdf", "custom-store-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "custom one", ["S0"]),
          makeTextBlock(documentId, 1, 1, "custom two", ["S1"]),
          makeTextBlock(documentId, 1, 2, "custom three", ["S2"]),
        ],
      });
    const base = new FakeVectorStore();
    const customStore: VectorStore = {
      name: base.name,
      collection: base.collection,
      ensureCollection: async (spec) => await base.ensureCollection(spec),
      upsert: async (records: VectorRecord[]) => {
        await base.upsert(records);
      },
      search: async (query) => await base.search(query),
      delete: async (refs) => await base.delete(refs),
      count: async () => await base.count(),
      close: async () => await base.close(),
    };
    const customEngine = makeEngine({
      vectorStore: customStore,
      embedBatchSize: 2,
      upsertBatchSize: 2,
    });

    const report = await customEngine.addDocuments(file);
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(base.calls.upsert.map((batch) => batch.length)).toEqual([2, 1]);
    expect(base.calls.upsertOptions).toEqual([undefined, undefined]);
    expect(base.points.size).toBe(3);
  });
});
