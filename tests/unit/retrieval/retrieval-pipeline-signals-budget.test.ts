import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChunkType } from "../../../src/contracts/retrieval.js";
import {
  EmbeddingError,
  InvalidArgumentError,
  RerankError,
  VectorStoreError,
} from "../../../src/errors.js";
import type { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import type { RerankClient } from "../../../src/retrieval/rerank.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createRetrievalPipelineHarness,
  expectRejection,
  makeChunk,
  makeDocument,
} from "./retrieval-pipeline-helpers.js";

const harness = createRetrievalPipelineHarness();
const { makePipeline, commitDoc, seedReadyIndex } = harness;

let store: EvidenceStore;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let pipeline: RetrievalPipeline;

describe("RetrievalPipeline", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    store = ctx.store;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    pipeline = ctx.pipeline;
  });

  afterEach(() => harness.cleanup());

  it("caches index validation per manifest indexVersion and revalidates after writes", async () => {
    await seedReadyIndex();
    const first = await pipeline.search("alpha");
    expect(first.hits.length).toBeGreaterThan(0);
    expect(vectorStore.calls.count).toBe(1);

    await pipeline.search("alpha", {
      filters: { documentIds: [first.hits[0]?.citation.documentId ?? ""] },
    });
    expect(vectorStore.calls.count).toBe(1);

    const newDoc = makeDocument("doc-1234567890abcdef", "New Doc");
    const newChunk = makeChunk(newDoc.id, 0, "Alpha delta new content.", {
      embeddingText: "alpha",
    });
    await commitDoc(newDoc, [newChunk]);
    await pipeline.search("alpha");
    expect(vectorStore.calls.count).toBe(2);

    const deleted = store.deleteDocuments([newDoc.id]);
    await vectorStore.delete(deleted.vectorRefs);
    await pipeline.search("alpha");
    expect(vectorStore.calls.count).toBe(3);

    vectorStore.resetCalls();
    const retryPipeline = makePipeline({});
    vectorStore.countError = new VectorStoreError("vector store unavailable", {
      code: "unavailable",
      retryable: true,
    });
    await expectRejection(retryPipeline.search("alpha"), VectorStoreError, "unavailable");
    expect(vectorStore.calls.count).toBe(1);
    vectorStore.countError = null;
    await retryPipeline.search("alpha");
    expect(vectorStore.calls.count).toBe(2);
  });

  it("pushes filters without materializing all chunk ids and handles empty filter arrays", async () => {
    const { doc1, doc1Chunks } = await seedReadyIndex();
    const getChunksSpy = vi.spyOn(store, "getChunks");
    const filtered = await pipeline.search("alpha", {
      filters: {
        documentIds: [doc1.id],
        pages: [2],
        chunkTypes: ["text"],
        excludeChunkTypes: ["table_row"],
      },
    });
    expect(filtered.hits.map((hit) => hit.citation.chunkId)).toEqual([doc1Chunks[1]?.id]);
    expect(getChunksSpy).not.toHaveBeenCalled();
    getChunksSpy.mockRestore();

    vectorStore.resetCalls();
    embedder.resetCalls();
    const events: Array<Record<string, unknown>> = [];
    for (const filters of [
      { documentIds: [] as string[] },
      { pages: [] as number[] },
      { chunkTypes: [] as ChunkType[] },
    ]) {
      const result = await pipeline.search("alpha", {
        filters,
        onTrace: (event) => {
          events.push({ ...event });
        },
      });
      expect(result.hits).toEqual([]);
      expect(result.context).toEqual([]);
    }
    expect(
      events.filter((event) => event.status === "skipped").map((event) => event.stage),
    ).toEqual(expect.arrayContaining(["embed", "lexical", "dense", "fusion", "rerank", "context"]));
    expect(
      events.filter((event) => event.stage !== "index_check" && event.stage !== "rerank"),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "skipped", code: "empty_filters" }),
      ]),
    );
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.search).toEqual([]);

    const excludedNothing = await pipeline.search("alpha", {
      filters: { excludeChunkTypes: [] },
    });
    expect(excludedNothing.hits.length).toBeGreaterThan(0);
  });

  it("validates SearchOptions.signal shape before index or network work", async () => {
    await seedReadyIndex();
    const invalidSignals: unknown[] = [
      null,
      {},
      { aborted: true },
      { aborted: false, addEventListener: () => {} },
      123,
      "signal",
    ];
    for (const signal of invalidSignals) {
      await expectRejection(
        pipeline.search("alpha", { signal: signal as AbortSignal }),
        InvalidArgumentError,
        "invalid_argument",
      );
    }
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(0);
    expect(vectorStore.calls.search).toEqual([]);
  });

  it("rejects pre-aborted search signals with EmbeddingError(aborted)", async () => {
    await seedReadyIndex();
    const controller = new AbortController();
    controller.abort(new Error("already cancelled"));
    const events: Array<Record<string, unknown>> = [];
    const error = await expectRejection(
      pipeline.search("alpha", {
        signal: controller.signal,
        onTrace: (event) => {
          events.push({ ...event });
        },
      }),
      EmbeddingError,
      "aborted",
    );
    expect((error as EmbeddingError).retryable).toBe(false);
    expect(embedder.calls[0]?.options?.signal).toBe(controller.signal);
    expect(vectorStore.calls.search).toEqual([]);
    expect(events.find((event) => event.stage === "embed")).toMatchObject({
      status: "error",
      code: "aborted",
    });
  });

  it("aborts an in-flight query embedding through the search signal", async () => {
    await seedReadyIndex();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const slowEmbedder = {
      embedQuery(_text: string, options?: { signal?: AbortSignal }): Promise<number[]> {
        receivedSignal = options?.signal;
        markStarted?.();
        return new Promise<number[]>((_resolve, reject) => {
          const signal = options?.signal;
          const fail = (): void => {
            reject(
              new EmbeddingError("embedding request aborted", {
                code: "aborted",
                retryable: false,
                cause: signal?.reason,
              }),
            );
          };
          if (signal?.aborted) {
            fail();
            return;
          }
          signal?.addEventListener("abort", fail, { once: true });
        });
      },
    };
    const events: Array<Record<string, unknown>> = [];
    const slowPipeline = makePipeline({ embedder: slowEmbedder });
    const searchPromise = slowPipeline.search("alpha", {
      signal: controller.signal,
      onTrace: (event) => {
        events.push({ ...event });
      },
    });
    await started;
    expect(receivedSignal).toBe(controller.signal);
    controller.abort(new Error("cancel embed"));
    const error = await expectRejection(searchPromise, EmbeddingError, "aborted");
    expect((error as EmbeddingError).retryable).toBe(false);
    expect(vectorStore.calls.search).toEqual([]);
    expect(events.find((event) => event.stage === "embed")).toMatchObject({
      status: "error",
      code: "aborted",
    });
  });

  it("passes the search signal to rerank and aborts slow rerank with RerankError(aborted)", async () => {
    await seedReadyIndex();
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const fakeRerank = {
      maxCandidates: 64,
      maxTextChars: 4_000,
      async rerank(
        _query: string,
        _texts: string[],
        options?: { signal?: AbortSignal },
      ): Promise<never> {
        receivedSignal = options?.signal;
        markStarted?.();
        await new Promise<void>((resolve) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new RerankError("rerank request aborted", {
          code: "aborted",
          retryable: false,
          attempts: 1,
        });
      },
    } as unknown as RerankClient;
    const events: Array<Record<string, unknown>> = [];
    const rerankPipeline = makePipeline({ rerankClient: fakeRerank, rerankEnabled: true });
    const searchPromise = rerankPipeline.search("alpha", {
      signal: controller.signal,
      onTrace: (event) => {
        events.push({ ...event });
      },
    });
    await started;
    expect(receivedSignal).toBe(controller.signal);
    controller.abort(new Error("cancel rerank"));
    const error = await expectRejection(searchPromise, RerankError, "aborted");
    expect((error as RerankError).retryable).toBe(false);
    expect(events.find((event) => event.stage === "rerank")).toMatchObject({
      status: "error",
      code: "aborted",
    });
  });

  it("propagates VectorStoreError from count and search", async () => {
    await seedReadyIndex();
    const countError = new VectorStoreError("vector store unavailable", {
      code: "unavailable",
      retryable: true,
    });
    vectorStore.countError = countError;
    const caughtCount = await expectRejection(
      pipeline.search("alpha"),
      VectorStoreError,
      "unavailable",
    );
    expect(caughtCount).toBe(countError);
    expect(caughtCount).toMatchObject({ retryable: true });
    expect(embedder.calls).toEqual([]);
    expect(vectorStore.calls.count).toBe(1);

    vectorStore.countError = null;
    const searchError = new VectorStoreError("vector search failed", {
      code: "operation_failed",
      retryable: false,
    });
    vectorStore.searchError = searchError;
    vectorStore.resetCalls();
    embedder.resetCalls();
    const caughtSearch = await expectRejection(
      pipeline.search("alpha"),
      VectorStoreError,
      "operation_failed",
    );
    expect(caughtSearch).toBe(searchError);
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.calls.search).toHaveLength(1);
  });
});
