import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Rag } from "../../src/client.js";
import type { RagConfig, RagDependencies } from "../../src/config/index.js";
import {
  AyakaRagError,
  ConfigError,
  IndexNotReadyError,
  InvalidArgumentError,
  RagLockedError,
} from "../../src/errors.js";
import { getChunkingHash } from "../../src/indexing/chunking.js";
import type { ParseResult, ParserSource } from "../../src/ingestion/parsers/types.js";
import { makeBlockId, NORMALIZER_VERSION } from "../../src/models.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function singleChunkResult(source: ParserSource): ParseResult {
  return {
    title: "Facade Document",
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks: [
      {
        id: makeBlockId(source.documentId, 1, 0),
        documentId: source.documentId,
        pageIndex: 1,
        orderIndex: 0,
        type: "text",
        text: "Facade searchable apples content.",
        sectionPath: ["Body"],
        bbox: null,
        level: null,
        metadata: {},
      },
    ],
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  };
}

async function expectError(
  promise: Promise<unknown>,
  errorClass: new (...args: never[]) => Error,
  code?: string,
): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(errorClass);
    if (code !== undefined) {
      expect((error as { code?: string }).code).toBe(code);
    }
    return error as Error;
  }
  throw new Error(`Expected rejection with ${errorClass.name}`);
}

describe("Rag facade", () => {
  let tempDir: string;
  let server: FakeEmbeddingServer;
  let serverUrl: string;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let currentRag: Rag | null = null;

  async function openRag(
    config: RagConfig,
    deps: RagDependencies = { parser, vectorStore },
  ): Promise<Rag> {
    const instance = await Rag.open(config, deps);
    currentRag = instance;
    return instance;
  }

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir: path.join(tempDir, "kb"),
      embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
      ...overrides,
    };
  }

  async function submitAndWait(
    instance: Rag,
    paths: string | string[],
    opts?: { force?: boolean },
  ) {
    const handle = await instance.submitDocuments(paths, opts);
    return await handle.wait();
  }

  function writeDoc(name: string, content = `document bytes for ${name}`): string {
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(docsDir, { recursive: true });
    const filePath = path.join(docsDir, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-facade-"));
    server = new FakeEmbeddingServer({ dimension: 8 });
    const started = await server.start();
    serverUrl = started.url;
    parser = new FakeParser();
    parser.result = singleChunkResult;
    vectorStore = new FakeVectorStore();
    currentRag = null;
  });

  afterEach(async () => {
    if (currentRag !== null) {
      try {
        await currentRag.close();
      } catch {
        // Preserve the test failure that left the instance open.
      }
      currentRag = null;
    }
    await server.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects invalid configuration with ConfigError before creating the KB", async () => {
    const kbDir = path.join(tempDir, "kb-invalid");
    const validEmbedding = {
      endpoint: "http://127.0.0.1:1/v1/embeddings",
      model: "fake-model",
    };
    const deps = { parser, vectorStore };
    delete process.env.AYAKA_TEST_MISSING_KEY;

    const missingEmbedding = await expectError(
      Rag.open({ dataDir: kbDir } as unknown as RagConfig, deps),
      ConfigError,
      "missing_embedding",
    );
    expect(missingEmbedding.message).toContain("embedding");

    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: { endpoint: " ", model: "fake-model" },
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: { endpoint: "http://embed.test/v1/embeddings", model: "" },
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: { endpoint: "ftp://embed.test/v1/embeddings", model: "fake-model" },
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(Rag.open({ dataDir: "", embedding: validEmbedding }, deps), ConfigError);
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          language: "fr" as unknown as RagConfig["language"],
        }),
        deps,
      ),
      ConfigError,
    );
    await expectError(Rag.open({ dataDir: kbDir, embedding: validEmbedding }), ConfigError);
    await expectError(
      Rag.open(
        { dataDir: kbDir, embedding: validEmbedding, mineru: { baseUrl: "http://mineru.test" } },
        deps,
      ),
      ConfigError,
    );
    await expectError(
      Rag.open({ dataDir: kbDir, embedding: validEmbedding }, { parser }),
      ConfigError,
    );
    const ambiguous = await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: {
            endpoint: "http://embed.test/v1/embeddings",
            model: "fake-model",
            apiKey: "super-secret",
            apiKeyEnv: "AYAKA_TEST_OTHER_KEY",
          },
        }),
        deps,
      ),
      ConfigError,
    );
    expect(ambiguous.message).not.toContain("super-secret");
    await expectError(
      Rag.open(
        baseConfig({
          dataDir: kbDir,
          embedding: {
            endpoint: "http://embed.test/v1/embeddings",
            model: "fake-model",
            apiKeyEnv: "AYAKA_TEST_MISSING_KEY",
          },
        }),
        deps,
      ),
      ConfigError,
      "missing_secret",
    );
    expect(existsSync(kbDir)).toBe(false);
    expect(server.requests).toHaveLength(0);
    expect(parser.closeCalls).toBe(0);
    expect(vectorStore.calls.close).toBe(0);
  });

  it("does not close injected adapters when open fails after SQLite initialization", async () => {
    const kbDir = path.join(tempDir, "kb-open-failure");
    const instancePromise = Rag.open(
      {
        dataDir: kbDir,
        embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
        qdrant: { url: "not a url" },
      },
      { parser },
    );
    await expect(instancePromise).rejects.toThrow();
    expect(parser.closeCalls).toBe(0);
    expect(vectorStore.calls.close).toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(existsSync(path.join(kbDir, "ayaka.sqlite3"))).toBe(true);
    expect(existsSync(path.join(kbDir, ".rag.lock"))).toBe(false);

    const reopened = await Rag.open(baseConfig({ dataDir: kbDir }), {
      parser: new FakeParser(),
      vectorStore: new FakeVectorStore(),
    });
    expect((await reopened.status()).state).toBe("empty");
    await reopened.close();
  });

  it("holds one exclusive .rag.lock per dataDir and allows reopen after close", async () => {
    const lockPath = path.join(tempDir, "kb", ".rag.lock");
    const first = await openRag(baseConfig());
    expect(existsSync(lockPath)).toBe(true);

    const dbFile = path.join(tempDir, "kb", "ayaka.sqlite3");
    const dbBefore = readFileSync(dbFile);
    const locked = await expectError(
      Rag.open(baseConfig(), { parser, vectorStore }),
      RagLockedError,
      "rag_locked",
    );
    expect(readFileSync(dbFile).equals(dbBefore)).toBe(true);
    expect(locked.name).toBe("RagLockedError");
    expect((locked as RagLockedError).owner).toMatchObject({
      pid: process.pid,
      hostname: os.hostname(),
      owner: expect.stringContaining("rag:"),
    });
    expect(existsSync(lockPath)).toBe(true);

    await first.close();
    currentRag = null;
    expect(existsSync(lockPath)).toBe(false);

    const reopened = await openRag(baseConfig());
    expect((await reopened.status()).state).toBe("empty");
    await reopened.close();
    currentRag = null;
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reports not_ready when the vector store is unavailable even for an empty KB", async () => {
    vectorStore.countError = new Error("qdrant is down");
    const instance = await openRag(baseConfig());
    const status = await instance.status();
    expect(status.state).toBe("not_ready");
    expect(status.vectorStore).toEqual({
      count: null,
      matchesChunks: null,
      error: "qdrant is down",
    });
    expect(status.issues.some((issue) => issue.includes("vector store unavailable"))).toBe(true);
  });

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
        embedding: { model: "fake-model" },
        chunkingHash: getChunkingHash(),
        lexical: { backend: "fts5_word_bm25", tokenizer: "porter unicode61" },
        vectorStore: { name: "fake-vector", collection: "fake_chunks" },
      },
      vectorStore: { count: 0, matchesChunks: true, error: null },
      manifest: null,
    });
    expect(vectorStore.calls.count).toBe(1);
    expect(server.requests).toHaveLength(0);

    expect("asTool" in instance).toBe(false);
    expect((instance as unknown as Record<string, unknown>).asTool).toBeUndefined();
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
    expect(ready.indexVersion).toBe(ready.manifest?.indexVersion);
    expect(ready.configuration).toEqual({
      language: "en",
      embedding: { model: "fake-model" },
      chunkingHash: getChunkingHash(),
      lexical: { backend: "fts5_word_bm25", tokenizer: "porter unicode61" },
      vectorStore: { name: "fake-vector", collection: "fake_chunks" },
    });
    expect(ready.vectorStore).toEqual({ count: 1, matchesChunks: true, error: null });
    expect(ready.manifest?.counts).toEqual({ documents: 1, chunks: 1 });
    expect(ready.manifest?.chunkingHash).toBe(getChunkingHash());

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
    expect(mismatch.issues.some((issue) => issue.includes("vector store count 2"))).toBe(true);
    expect(mismatch.indexVersion).toBe(ready.indexVersion);
    expect(mismatch.manifest).toEqual(ready.manifest);

    vectorStore.countError = new Error("qdrant is down");
    const unavailable = await instance.status();
    expect(unavailable.state).toBe("not_ready");
    expect(unavailable.vectorStore).toEqual({
      count: null,
      matchesChunks: null,
      error: "qdrant is down",
    });
    expect(
      unavailable.issues.some((issue) =>
        issue.includes("vector store unavailable: qdrant is down"),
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
          filters: { chunkTypes: "text" as unknown as string[] },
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
    currentRag = null;

    const changedModel = await openRag(
      baseConfig({
        embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "different-model" },
      }),
    );
    const modelStatus = await changedModel.status();
    expect(modelStatus.state).toBe("not_ready");
    expect(modelStatus.issues.some((issue) => issue.includes("embedding model"))).toBe(true);
    await expectError(changedModel.search("apples"), IndexNotReadyError, "index_stale");
    await expectError(changedModel.submitDocuments(docPath), IndexNotReadyError, "index_stale");
    expect(parser.parseCalls).toHaveLength(1);
    await changedModel.close();
    currentRag = null;

    const otherVectorStore = new FakeVectorStore({ collection: "other_collection" });
    const changedStore = await openRag(baseConfig(), { parser, vectorStore: otherVectorStore });
    const storeStatus = await changedStore.status();
    expect(storeStatus.state).toBe("not_ready");
    expect(storeStatus.issues.some((issue) => issue.includes("vector store"))).toBe(true);
    await expectError(changedStore.search("apples"), IndexNotReadyError, "index_stale");
    await expectError(changedStore.submitDocuments(docPath), IndexNotReadyError, "index_stale");
    expect(otherVectorStore.calls.upsert).toHaveLength(0);
  });

  it("closes idempotently and rejects operations after close", async () => {
    const instance = await openRag(baseConfig());
    expect((instance as unknown as Record<string, unknown>).startWorker).toBeUndefined();
    await instance.close();
    await instance.close();
    expect(parser.closeCalls).toBe(1);
    expect(vectorStore.calls.close).toBe(1);
    expect(server.requests).toHaveLength(0);

    const docPath = writeDoc("after-close.pdf");
    for (const call of [
      () => instance.submitDocuments(docPath),
      () => instance.search("apples"),
      () => instance.status(),
    ]) {
      const error = await expectError(call(), AyakaRagError, "closed");
      expect(error.message).toContain("closed");
    }
    expect(parser.parseCalls).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
  });

  it("validates JobHandle options and cancel reason through the public handle", async () => {
    const instance = await openRag(baseConfig());
    const handle = await instance.submitDocuments([]);
    await expect(handle.cancel("")).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(handle.cancel("   ")).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(handle.wait({ timeoutMs: 0 })).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(handle.wait({ unknown: true } as never)).rejects.toBeInstanceOf(
      InvalidArgumentError,
    );
    await expect(handle.wait({ timeoutMs: 5000 })).resolves.toMatchObject({
      total: 0,
      ingested: 0,
      skipped: 0,
      failed: 0,
      items: [],
    });
  });

  it("rejects JobHandle operations after close with closed error", async () => {
    const instance = await openRag(baseConfig());
    const docPath = writeDoc("handle-before-close.pdf");
    const handle = await instance.submitDocuments(docPath);
    await instance.close();
    currentRag = null;
    for (const call of [
      () => handle.snapshot(),
      () => handle.wait(),
      () => handle.cancel("late"),
      () => handle.retry(),
    ]) {
      const error = await expectError(call(), AyakaRagError, "closed");
      expect(error.message).toContain("closed");
    }
  });
});
