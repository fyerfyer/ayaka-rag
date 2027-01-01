import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChunkType } from "../../../src/contracts/retrieval.js";
import { IndexNotReadyError, InvalidArgumentError } from "../../../src/errors.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import type { FakeEmbeddingServer } from "../../fakes/fake-embedding-server.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import { createRagFacadeHarness, expectError } from "./rag-facade-helpers.js";

const harness = createRagFacadeHarness();
const { openRag, baseConfig, submitAndWait, writeDoc } = harness;

let tempDir: string;
let server: FakeEmbeddingServer;
let serverUrl: string;
let parser: FakeParser;
let vectorStore: FakeVectorStore;

describe("Rag facade", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    server = ctx.server;
    serverUrl = ctx.serverUrl;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

  it("opens without network activity and reports an empty status", async () => {
    const instance = await openRag(baseConfig({ language: "en" }));
    expect(server.requests).toHaveLength(0);
    expect(parser.parseCalls).toHaveLength(0);
    expect(parser.fingerprintCalls).toHaveLength(0);
    expect(vectorStore.calls.count).toBe(0);
    expect(vectorStore.calls.ensureCollection).toHaveLength(0);
    expect(vectorStore.calls.upsert).toHaveLength(0);
    expect(vectorStore.calls.search).toHaveLength(0);

    const status = await instance.status();
    expect(status).toEqual({
      state: "empty",
      issues: [],
      dataDir: path.join(tempDir, "kb"),
      indexVersion: null,
      builtAt: null,
      counts: {
        documents: 0,
        pages: 0,
        blocks: 0,
        tables: 0,
        tableCells: 0,
        chunks: 0,
      },
      configuration: {
        language: "en",
        embedding: {
          model: "fake-model",
          dimension: null,
          normalize: true,
          maxInputChars: 12_000,
          queryPrefix: "",
          documentPrefix: "",
        },
        chunkingHash: getChunkingHash(),
        lexical: { backend: "fts5_word_bm25", tokenizer: "porter unicode61" },
        vectorStore: { name: "fake-vector", collection: "fake_chunks" },
      },
      vectorStore: { count: 0, matchesChunks: true, error: null },
    });
    expect(status).not.toHaveProperty("manifest");
    expect(vectorStore.calls.count).toBe(1);
    expect(server.requests).toHaveLength(0);

    expect("asTool" in instance).toBe(false);
    expect((instance as unknown as Record<string, unknown>).asTool).toBeUndefined();
  });

  it("wires the configured language resource into the chunking hash", async () => {
    const instance = await openRag(baseConfig({ language: "zh" }));
    const status = await instance.status();
    expect(status.configuration.language).toBe("zh");
    expect(status.configuration.chunkingHash).toBe(getChunkingHash("zh"));
    expect(status.configuration.chunkingHash).not.toBe(getChunkingHash("en"));
    await instance.close();
    harness.currentRag = null;
  });

  it("reports ready after ingestion and not_ready for vector mismatches or errors", async () => {
    const docPath = writeDoc("doc.pdf", "facade-doc-bytes");
    const instance = await openRag(baseConfig());
    const report = await submitAndWait(instance, docPath);
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });

    const ready = await instance.status();
    expect(ready.state).toBe("ready");
    expect(ready.issues).toEqual([]);
    expect(ready.counts).toMatchObject({ documents: 1, pages: 1, blocks: 1, chunks: 1 });
    expect(ready.indexVersion).toBe(report.indexVersion);
    expect(ready.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(ready).not.toHaveProperty("manifest");
    expect(ready.configuration).toEqual({
      language: "en",
      embedding: {
        model: "fake-model",
        dimension: 8,
        normalize: true,
        maxInputChars: 12_000,
        queryPrefix: "",
        documentPrefix: "",
      },
      chunkingHash: getChunkingHash(),
      lexical: { backend: "fts5_word_bm25", tokenizer: "porter unicode61" },
      vectorStore: { name: "fake-vector", collection: "fake_chunks" },
    });
    expect(ready.vectorStore).toEqual({ count: 1, matchesChunks: true, error: null });

    await vectorStore.upsert([
      {
        documentId: "doc-other",
        chunkId: "c-other-00000",
        vectorHash: "other-hash",
        vector: [1, 0, 0, 0, 0, 0, 0, 0],
        payload: {
          documentId: "doc-other",
          chunkId: "c-other-00000",
          vectorHash: "other-hash",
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
    const mismatch = await instance.status();
    expect(mismatch.state).toBe("not_ready");
    expect(mismatch.vectorStore).toEqual({ count: 2, matchesChunks: false, error: null });
    expect(
      mismatch.issues.some(
        (issue) =>
          issue.code === "vector_count_mismatch" && issue.message.includes("vector store count 2"),
      ),
    ).toBe(true);
    expect(mismatch.indexVersion).toBe(ready.indexVersion);
    expect(mismatch.builtAt).toBe(ready.builtAt);
    expect(mismatch).not.toHaveProperty("manifest");

    vectorStore.countError = new Error("qdrant is down");
    const unavailable = await instance.status();
    expect(unavailable.state).toBe("not_ready");
    expect(unavailable.vectorStore).toEqual({
      count: null,
      matchesChunks: null,
      error: "qdrant is down",
    });
    expect(
      unavailable.issues.some(
        (issue) =>
          issue.code === "vector_store_unavailable" &&
          issue.message.includes("vector store unavailable: qdrant is down"),
      ),
    ).toBe(true);
    expect(unavailable.indexVersion).toBe(ready.indexVersion);
  });

  it("validates search arguments and rejects searches before an index exists", async () => {
    const instance = await openRag(baseConfig());
    const invalidCalls: Array<() => Promise<unknown>> = [
      () => instance.search(""),
      () => instance.search("   "),
      () => instance.search("query", { topK: 0 }),
      () => instance.search("query", { topK: 101 }),
      () => instance.search("query", { topK: 1.5 }),
      () => instance.search("query", { maxContextChars: 0 }),
      () => instance.search("query", { filters: { pages: [0] } }),
      () =>
        instance.search("query", {
          filters: { chunkTypes: "text" as unknown as ChunkType[] },
        }),
      () =>
        instance.search("query", {
          filters: { chunkTypes: ["bogus" as ChunkType] },
        }),
      () =>
        instance.search("query", {
          filters: { excludeChunkTypes: ["bogus" as ChunkType] },
        }),
    ];
    for (const call of invalidCalls) {
      await expectError(call(), InvalidArgumentError);
    }
    expect(server.requests).toHaveLength(0);
    expect(vectorStore.calls.search).toHaveLength(0);

    const missing = await expectError(
      instance.search("apples"),
      IndexNotReadyError,
      "index_missing",
    );
    expect(missing.message).toContain("manifest");
    expect(server.requests).toHaveLength(0);
    expect(vectorStore.calls.search).toHaveLength(0);
  });

  it("fails fast on status/search/addDocuments after reopening the same dataDir with a different embedding model or vector store", async () => {
    const docPath = writeDoc("model-switch.pdf");
    const first = await openRag(baseConfig());
    const report = await submitAndWait(first, docPath);
    expect(report.ingested).toBe(1);
    await first.close();
    harness.currentRag = null;

    const changedModel = await openRag(
      baseConfig({
        embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "different-model" },
      }),
    );
    const modelStatus = await changedModel.status();
    expect(modelStatus.state).toBe("not_ready");
    expect(
      modelStatus.issues.some(
        (issue) => issue.code === "index_stale" && issue.message.includes("embedding model"),
      ),
    ).toBe(true);
    await expectError(changedModel.search("apples"), IndexNotReadyError, "index_stale");
    await expectError(changedModel.submitDocuments(docPath), IndexNotReadyError, "index_stale");
    expect(parser.parseCalls).toHaveLength(1);
    await changedModel.close();
    harness.currentRag = null;

    const otherVectorStore = new FakeVectorStore({ collection: "other_collection" });
    const changedStore = await openRag(baseConfig(), { parser, vectorStore: otherVectorStore });
    const storeStatus = await changedStore.status();
    expect(storeStatus.state).toBe("not_ready");
    expect(
      storeStatus.issues.some(
        (issue) => issue.code === "index_stale" && issue.message.includes("vector store"),
      ),
    ).toBe(true);
    await expectError(changedStore.search("apples"), IndexNotReadyError, "index_stale");
    await expectError(changedStore.submitDocuments(docPath), IndexNotReadyError, "index_stale");
    expect(otherVectorStore.calls.upsert).toHaveLength(0);
  });

  it("caches search index validation per manifest version while status stays deep", async () => {
    const docPath = writeDoc("cache.pdf", "cache-bytes");
    const instance = await openRag(baseConfig());
    await submitAndWait(instance, docPath);
    vectorStore.resetCalls();

    const first = await instance.search("apples");
    expect(first.hits.length).toBeGreaterThan(0);
    expect(vectorStore.calls.count).toBe(1);
    await instance.search("apples");
    expect(vectorStore.calls.count).toBe(1);

    const status = await instance.status();
    expect(status.state).toBe("ready");
    expect(vectorStore.calls.count).toBe(2);

    const secondPath = writeDoc("cache2.pdf", "cache-bytes-2");
    await submitAndWait(instance, secondPath);
    await instance.search("apples");
    expect(vectorStore.calls.count).toBe(3);
  });
});
