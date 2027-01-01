import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ParseResult, ParserSource, VectorStore } from "../../src/adapters.js";
import { Rag } from "../../src/client.js";
import type { RagConfig, RagDependencies } from "../../src/contracts/config.js";
import { makeBlockId } from "../../src/domain/ids.js";
import { NORMALIZER_VERSION } from "../../src/domain/versions.js";
import {
  AyakaRagError,
  EmbeddingError,
  IndexNotReadyError,
  IngestLockedError,
  VectorStoreError,
} from "../../src/errors.js";
import { openDatabase } from "../../src/storage/sqlite.js";
import { IngestWriteLock } from "../../src/storage/write-lock.js";
import { FakeEmbeddingServer } from "../fakes/fake-embedding-server.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function chunkedResult(sections: string[]): (source: ParserSource) => ParseResult {
  return (source) => ({
    title: "Repair Document",
    pages: [{ documentId: source.documentId, pageIndex: 1, width: null, height: null }],
    blocks: sections.map((text, index) => ({
      id: makeBlockId(source.documentId, 1, index),
      documentId: source.documentId,
      pageIndex: 1,
      orderIndex: index,
      type: "text",
      text,
      sectionPath: [`Section ${index}`],
      bbox: null,
      level: null,
      metadata: {},
    })),
    tables: [],
    cells: [],
    imageAssets: [],
    parserVersion: "fake-parser-1",
    parserFingerprint: "fake-parser-fingerprint",
    normalizerVersion: NORMALIZER_VERSION,
  });
}

function orphanRecord(): {
  documentId: string;
  chunkId: string;
  vectorHash: string;
  vector: number[];
  payload: {
    documentId: string;
    chunkId: string;
    vectorHash: string;
    chunkType: string;
    pages: number[];
    chunkIndex: number;
    sectionPath: string[];
    blockIds: string[];
    tableId: null;
    rowIndex: null;
    cellIds: string[];
    headerPath: string[];
    unit: string;
  };
} {
  const documentId = "doc-orphan0000000";
  const chunkId = "c-orphan-00000";
  const vectorHash = "orphan-vector-hash";
  return {
    documentId,
    chunkId,
    vectorHash,
    vector: [1, 0, 0, 0, 0, 0, 0, 0],
    payload: {
      documentId,
      chunkId,
      vectorHash,
      chunkType: "text",
      pages: [1],
      chunkIndex: 0,
      sectionPath: ["Orphan"],
      blockIds: ["b-orphan"],
      tableId: null,
      rowIndex: null,
      cellIds: [],
      headerPath: [],
      unit: "",
    },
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

describe("Rag.repairIndex", () => {
  let tempDir: string;
  let dataDir: string;
  let server: FakeEmbeddingServer;
  let serverUrl: string;
  let parser: FakeParser;
  let vectorStore: FakeVectorStore;
  let currentRag: Rag | null = null;

  function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
    return {
      dataDir,
      embedding: { endpoint: `${serverUrl}/v1/embeddings`, model: "fake-model" },
      ...overrides,
    };
  }

  async function openRag(
    options: { config?: Partial<RagConfig>; deps?: RagDependencies } = {},
  ): Promise<Rag> {
    const instance = await Rag.open(
      baseConfig(options.config),
      options.deps ?? { parser, vectorStore },
    );
    currentRag = instance;
    return instance;
  }

  async function submit(instance: Rag, filePath: string) {
    const handle = await instance.submitDocuments(filePath);
    return await handle.wait();
  }

  function writeDoc(name: string, content: string): string {
    const docsDir = path.join(tempDir, "docs");
    mkdirSync(docsDir, { recursive: true });
    const filePath = path.join(docsDir, name);
    writeFileSync(filePath, content);
    return filePath;
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "ayaka-rag-repair-"));
    dataDir = path.join(tempDir, "kb");
    server = new FakeEmbeddingServer({ dimension: 8 });
    const started = await server.start();
    serverUrl = started.url;
    parser = new FakeParser();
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

  it("deletes orphan points, reports counts, and restores search", async () => {
    const filePath = writeDoc("orphan.pdf", "orphan-bytes");
    parser.result = chunkedResult(["alpha apples content", "beta bananas content"]);
    const instance = await openRag();
    const report = await submit(instance, filePath);
    expect(report.ingested).toBe(1);
    expect(vectorStore.points.size).toBe(2);

    await vectorStore.upsert([orphanRecord()]);
    expect(vectorStore.points.size).toBe(3);
    await expectError(instance.search("alpha"), IndexNotReadyError, "vector_count_mismatch");

    const requestsBefore = server.requests.length;
    const repair = await instance.repairIndex();
    expect(repair).toEqual({
      expectedPoints: 2,
      existingPoints: 3,
      orphanPointsDeleted: 1,
      missingPointsReembedded: 0,
    });
    expect(vectorStore.points.size).toBe(2);
    expect(
      [...vectorStore.points.values()].some((point) => point.documentId === "doc-orphan0000000"),
    ).toBe(false);
    expect(vectorStore.calls.delete.flat()).toContainEqual({
      documentId: "doc-orphan0000000",
      chunkId: "c-orphan-00000",
      vectorHash: "orphan-vector-hash",
    });
    expect(server.requests).toHaveLength(requestsBefore);

    const recovered = await instance.search("alpha");
    expect(recovered.hits.length).toBeGreaterThan(0);
  });

  it("re-embeds missing points in batches and restores the vector count", async () => {
    const filePath = writeDoc("missing.pdf", "missing-bytes");
    parser.result = chunkedResult([
      "alpha first section content",
      "beta second section content",
      "gamma third section content",
    ]);
    const instance = await openRag({
      config: {
        embedding: {
          endpoint: `${serverUrl}/v1/embeddings`,
          model: "fake-model",
          batchSize: 1,
        },
        ingest: { parseConcurrency: 1, upsertBatchSize: 1 },
      },
    });
    const report = await submit(instance, filePath);
    expect(report.items[0]?.chunkCount).toBe(3);
    expect(vectorStore.points.size).toBe(3);

    const pointKeys = [...vectorStore.points.keys()];
    expect(pointKeys).toHaveLength(3);
    for (const key of pointKeys.slice(0, 2)) {
      vectorStore.points.delete(key);
    }
    expect(vectorStore.points.size).toBe(1);
    await expectError(instance.search("alpha"), IndexNotReadyError, "vector_count_mismatch");

    vectorStore.resetCalls();
    const requestsBefore = server.requests.length;
    const repair = await instance.repairIndex();
    expect(repair).toEqual({
      expectedPoints: 3,
      existingPoints: 1,
      orphanPointsDeleted: 0,
      missingPointsReembedded: 2,
    });
    expect(vectorStore.points.size).toBe(3);
    expect(vectorStore.calls.listPointRefs).toBe(1);
    expect(server.requests.length - requestsBefore).toBe(2);
    for (const request of server.requests.slice(requestsBefore)) {
      const input = (request.body as { input?: unknown }).input;
      expect(Array.isArray(input)).toBe(true);
      expect((input as unknown[]).length).toBe(1);
    }
    expect(vectorStore.calls.upsert.map((batch) => batch.length)).toEqual([1, 1]);

    const recovered = await instance.search("alpha");
    expect(recovered.hits.length).toBeGreaterThan(0);
    expect(await vectorStore.count()).toBe(3);
  });

  it("rejects repairIndex on a missing index or an index without chunks", async () => {
    const instance = await openRag();
    const missing = await expectError(instance.repairIndex(), IndexNotReadyError, "index_missing");
    expect(missing.message).toContain("manifest");
    expect(vectorStore.calls.listPointRefs).toBe(0);

    const filePath = writeDoc("empty.pdf", "empty-bytes");
    parser.result = () => ({
      title: "Empty",
      pages: [],
      blocks: [],
      tables: [],
      cells: [],
      imageAssets: [],
      parserVersion: "fake-parser-1",
      parserFingerprint: "fake-parser-fingerprint",
      normalizerVersion: NORMALIZER_VERSION,
    });
    const emptyReport = await submit(instance, filePath);
    expect(emptyReport.items[0]?.status).toBe("skipped");
    const noChunks = await expectError(instance.repairIndex(), IndexNotReadyError, "index_missing");
    expect(noChunks.message).toContain("no chunks");
    expect(vectorStore.calls.listPointRefs).toBe(0);
    expect(vectorStore.calls.count).toBe(0);
  });

  it("requires the ingest write lock and rejects lock conflicts", async () => {
    const filePath = writeDoc("locked.pdf", "locked-bytes");
    parser.result = chunkedResult(["alpha locked content"]);
    const instance = await openRag();
    await submit(instance, filePath);

    const lock = new IngestWriteLock(dataDir);
    await lock.runExclusive("test-holder", async () => {
      await expectError(instance.repairIndex(), IngestLockedError, "ingest_locked");
    });
    expect(vectorStore.calls.listPointRefs).toBe(0);

    const report = await instance.repairIndex();
    expect(report).toEqual({
      expectedPoints: 1,
      existingPoints: 1,
      orphanPointsDeleted: 0,
      missingPointsReembedded: 0,
    });
  });

  it("rejects vector stores without listPointRefs", async () => {
    const filePath = writeDoc("unsupported.pdf", "unsupported-bytes");
    parser.result = chunkedResult(["alpha unsupported content"]);
    const baseStore = new FakeVectorStore();
    const unsupportedStore: VectorStore = {
      name: baseStore.name,
      collection: baseStore.collection,
      ensureCollection: baseStore.ensureCollection.bind(baseStore),
      upsert: baseStore.upsert.bind(baseStore),
      search: baseStore.search.bind(baseStore),
      delete: baseStore.delete.bind(baseStore),
      count: baseStore.count.bind(baseStore),
      close: baseStore.close.bind(baseStore),
    };
    const instance = await openRag({ deps: { parser, vectorStore: unsupportedStore } });
    await submit(instance, filePath);
    const error = await expectError(instance.repairIndex(), VectorStoreError, "operation_failed");
    expect((error as VectorStoreError).retryable).toBe(false);
    expect(error.message).toContain("listPointRefs");
  });

  it("fails on embedding dimension mismatch and propagates upsert failures", async () => {
    const filePath = writeDoc("failures.pdf", "failures-bytes");
    parser.result = chunkedResult(["alpha failures content"]);
    const first = await openRag();
    await submit(first, filePath);
    expect(vectorStore.points.size).toBe(1);
    const pointKey = [...vectorStore.points.keys()][0];
    if (pointKey === undefined) throw new Error("expected point");
    vectorStore.points.delete(pointKey);
    vectorStore.upsertError = new VectorStoreError("upsert failed", {
      code: "unavailable",
      retryable: true,
    });

    const upsertError = await expectError(first.repairIndex(), VectorStoreError, "unavailable");
    expect((upsertError as VectorStoreError).retryable).toBe(true);
    expect(vectorStore.points.size).toBe(0);

    vectorStore.upsertError = null;
    const repaired = await first.repairIndex();
    expect(repaired.missingPointsReembedded).toBe(1);
    expect(vectorStore.points.size).toBe(1);
    await first.close();
    currentRag = null;

    vectorStore.points.clear();
    const wrongDimensionServer = new FakeEmbeddingServer({ dimension: 4 });
    const wrongStarted = await wrongDimensionServer.start();
    let mismatch: Rag | null = null;
    try {
      mismatch = await openRag({
        config: {
          embedding: { endpoint: `${wrongStarted.url}/v1/embeddings`, model: "fake-model" },
        },
      });
      const error = await expectError(mismatch.repairIndex(), EmbeddingError, "dimension_mismatch");
      expect((error as EmbeddingError).retryable).toBe(false);
      expect(vectorStore.points.size).toBe(0);
    } finally {
      if (mismatch !== null) {
        await mismatch.close();
        currentRag = null;
      }
      await wrongDimensionServer.close();
    }
  });

  it("rejects repairIndex when lexical rowid mapping or row_count drifts", async () => {
    const filePath = writeDoc("projection-drift.pdf", "projection-drift-bytes");
    parser.result = chunkedResult(["alpha drift content", "beta drift content"]);
    const instance = await openRag();
    await submit(instance, filePath);
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      db.prepare(
        "UPDATE lexical_projection_meta SET row_count = 99 WHERE table_name = 'chunks_fts_word'",
      ).run();
    } finally {
      db.close();
    }
    vectorStore.resetCalls();
    const error = await expectError(
      instance.repairIndex(),
      IndexNotReadyError,
      "projection_missing",
    );
    expect(error.message).toContain("row_count");
    expect(vectorStore.calls.listPointRefs).toBe(0);
    expect(vectorStore.calls.count).toBe(0);

    const db2 = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      db2
        .prepare(
          "UPDATE lexical_projection_meta SET row_count = 2 WHERE table_name = 'chunks_fts_word'",
        )
        .run();
      db2.prepare("DELETE FROM lexical_projection_rowids").run();
    } finally {
      db2.close();
    }
    const mappingError = await expectError(
      instance.repairIndex(),
      IndexNotReadyError,
      "projection_missing",
    );
    expect(mappingError.message).toContain("mapping");

    const reingest = await instance.submitDocuments(filePath, { force: true });
    await reingest.wait();
    const repaired = await instance.repairIndex();
    expect(repaired.missingPointsReembedded).toBe(0);
    expect(repaired.expectedPoints).toBe(2);
  });

  it("rejects repairIndex when lexical projection is stale without touching vectorStore", async () => {
    const filePath = writeDoc("projection.pdf", "projection-bytes");
    parser.result = chunkedResult(["alpha projection content", "beta projection content"]);
    const instance = await openRag();
    const report = await submit(instance, filePath);
    expect(report.ingested).toBe(1);
    expect(vectorStore.points.size).toBe(2);

    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      db.prepare("DELETE FROM chunks_fts_word").run();
    } finally {
      db.close();
    }
    vectorStore.resetCalls();
    const error = await expectError(
      instance.repairIndex(),
      IndexNotReadyError,
      "projection_missing",
    );
    expect(error.message).toContain("lexical projection");
    expect(vectorStore.calls.listPointRefs).toBe(0);
    expect(vectorStore.calls.delete).toHaveLength(0);
    expect(vectorStore.calls.upsert).toHaveLength(0);
    expect(vectorStore.calls.count).toBe(0);

    const status = await instance.status();
    expect(
      status.issues.some(
        (issue) =>
          issue.code === "projection_missing" && issue.message.includes("lexical projection"),
      ),
    ).toBe(true);

    const reingest = await instance.submitDocuments(filePath, { force: true });
    await reingest.wait();
    const repaired = await instance.repairIndex();
    expect(repaired).toEqual({
      expectedPoints: 2,
      existingPoints: 2,
      orphanPointsDeleted: 0,
      missingPointsReembedded: 0,
    });
  });

  it("keeps stale manifest errors ahead of lexical projection errors during repairIndex", async () => {
    const filePath = writeDoc("priority.pdf", "priority-bytes");
    parser.result = chunkedResult(["alpha priority content"]);
    const instance = await openRag();
    await submit(instance, filePath);
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      db.prepare("DELETE FROM chunks_fts_word").run();
      const row = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      const manifest = JSON.parse(row.manifest_json) as Record<string, unknown>;
      manifest.corpusHash = "stale-hash";
      db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
        JSON.stringify(manifest),
      );
    } finally {
      db.close();
    }
    vectorStore.resetCalls();
    await expectError(instance.repairIndex(), IndexNotReadyError, "index_stale");
    expect(vectorStore.calls.listPointRefs).toBe(0);
    expect(vectorStore.calls.delete).toHaveLength(0);
    expect(vectorStore.calls.upsert).toHaveLength(0);
  });

  it("rejects repairIndex when manifest hashes or counts are stale", async () => {
    const filePath = writeDoc("stale.pdf", "stale bytes");
    parser.result = chunkedResult(["stale apples content"]);
    const instance = await openRag();
    const report = await submit(instance, filePath);
    if (report.ingested !== 1) throw new Error("expected ingestion");
    const db = openDatabase(path.join(dataDir, "ayaka.sqlite3"));
    try {
      const row = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
        manifest_json: string;
      };
      const manifest = JSON.parse(row.manifest_json) as Record<string, unknown>;
      manifest.corpusHash = "stale-hash";
      db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run(
        JSON.stringify(manifest),
      );
    } finally {
      db.close();
    }
    await expectError(instance.repairIndex(), IndexNotReadyError, "index_stale");
  });

  it("rejects repairIndex after close", async () => {
    const instance = await openRag();
    await instance.close();
    currentRag = null;
    const error = await expectError(instance.repairIndex(), AyakaRagError, "closed");
    expect(error.message).toContain("closed");
  });
});
