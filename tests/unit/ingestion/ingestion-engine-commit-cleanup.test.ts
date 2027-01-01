import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeDocumentId, sha256Hex } from "../../../src/domain/ids.js";
import { IndexNotReadyError, StorageError, VectorStoreError } from "../../../src/errors.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import { cleanupReplacedDocuments } from "../../../src/ingestion/document-upsert.js";
import type { IngestionEngine } from "../../../src/ingestion/engine.js";
import { RetrievalPipeline } from "../../../src/retrieval/pipeline.js";
import type { ArtifactStore } from "../../../src/storage/artifacts.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { type Db, LEXICAL_TABLE_NAME } from "../../../src/storage/sqlite.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createIngestionEngineHarness,
  makeTextBlock,
  textResult,
} from "./ingestion-engine-helpers.js";

const harness = createIngestionEngineHarness();
const { makeEngine, writeInput } = harness;

let db: Db;
let store: EvidenceStore;
let artifacts: ArtifactStore;
let parser: FakeParser;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;
let engine: IngestionEngine;

describe("IngestionEngine", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    db = ctx.db;
    store = ctx.store;
    artifacts = ctx.artifacts;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    engine = ctx.engine;
  });

  afterEach(() => harness.cleanup());

  it("fails fast when the existing index manifest is incompatible with engine configuration", async () => {
    const firstFile = writeInput("compatible.pdf", "compatible-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "compatible content")],
      });
    await engine.addDocuments(firstFile);
    const manifestBefore = store.getManifest();
    const parseCallsBefore = parser.parseCalls.length;
    const secondFile = writeInput("second.pdf", "second-bytes");

    const mismatchedEngines: IngestionEngine[] = [
      makeEngine({ embeddingModel: "other-model" }),
      makeEngine({ embeddingNormalize: false }),
      makeEngine({ embeddingMaxInputChars: 500 }),
      makeEngine({ embeddingQueryPrefix: "query: " }),
      makeEngine({ embeddingDocumentPrefix: "passage: " }),
      makeEngine({ vectorStore: new FakeVectorStore({ collection: "other_collection" }) }),
      makeEngine({ vectorStore: new FakeVectorStore({ name: "other-vector" }) }),
    ];
    for (const candidate of mismatchedEngines) {
      await expect(candidate.addDocuments(secondFile)).rejects.toBeInstanceOf(IndexNotReadyError);
      await expect(candidate.addDocuments(secondFile)).rejects.toMatchObject({
        code: "index_stale",
      });
      expect(store.getManifest()).toEqual(manifestBefore);
      expect(store.counts().documents).toBe(1);
    }
    expect(parser.parseCalls).toHaveLength(parseCallsBefore);
  });

  it("cleans up new vector points and keeps old canonical state when a replacement commit fails", async () => {
    const file = writeInput("atomic-replace.pdf", "atomic-replace-bytes");
    let chunkTexts = ["old alpha", "old beta"];
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          chunkTexts.map((text, index) => makeTextBlock(documentId, 1, index, text, [`S${index}`])),
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const oldChunks = store.getChunks(documentId);
    const oldManifest = store.getManifest();

    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'commit boom');
      END;
    `);
    chunkTexts = ["new alpha", "new beta"];
    await expect(engine.addDocuments(file, { force: true })).rejects.toBeInstanceOf(StorageError);

    expect(store.getChunks(documentId)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(
      db.prepare(`SELECT COUNT(*) AS count FROM ${LEXICAL_TABLE_NAME}`).get() as {
        count: number;
      },
    ).toEqual({ count: oldChunks.length });
    expect(vectorStore.points.size).toBe(oldChunks.length);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash).sort()).toEqual(
      oldChunks.map((chunk) => sha256Hex(chunk.embeddingText)).sort(),
    );
    db.exec("DROP TRIGGER fail_manifest_update");
  });

  it("cleans up already-upserted batches and keeps old index searchable when a later upsert batch fails", async () => {
    const file = writeInput("partial-batch.pdf", "partial-batch-bytes");
    const chunkTexts = ["old alpha content"];
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          chunkTexts.map((text, index) => makeTextBlock(documentId, 1, index, text, [`S${index}`])),
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const oldChunks = store.getChunks(documentId);
    const oldManifest = store.getManifest();
    const oldPoints = [...vectorStore.points.values()].map((point) => ({ ...point }));

    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          ["new one", "new two", "new three"].map((text, index) =>
            makeTextBlock(documentId, 1, index, text, [`N${index}`]),
          ),
      });
    vectorStore.resetCalls();
    vectorStore.upsertError = new VectorStoreError("second batch failed", {
      code: "unavailable",
      retryable: true,
    });
    vectorStore.upsertFailOnCall = 2;
    const failingEngine = makeEngine({ upsertBatchSize: 2 });
    await expect(failingEngine.addDocuments(file, { force: true })).rejects.toMatchObject({
      name: "VectorStoreError",
      code: "unavailable",
    });

    expect(store.getChunks(documentId)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(vectorStore.points.size).toBe(oldChunks.length);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash).sort()).toEqual(
      oldPoints.map((point) => point.vectorHash).sort(),
    );
    const deleted = vectorStore.calls.delete.flat();
    expect(deleted).toHaveLength(2);
    expect(deleted.every((ref) => ref.vectorHash.length === 64)).toBe(true);

    vectorStore.upsertError = null;
    vectorStore.upsertFailOnCall = null;
    const pipeline = new RetrievalPipeline({
      store,
      lexical: new LexicalIndex(db, { stopwords: new Set() }),
      vectorStore,
      embedder,
      embeddingModel: "fake-embed",
      embeddingNormalize: true,
      chunkingHash: getChunkingHash(),
      defaultTopK: 5,
      defaultMaxContextChars: 14_000,
    });
    const result = await pipeline.search("old alpha content");
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]?.citation.chunkId).toBe(oldChunks[0]?.id);
  });

  it("uses embeddingText digest for vector identity and cleanup when title/section changes with same text", async () => {
    const file = writeInput("embedding-input.pdf", "embedding-input-bytes");
    parser.result = (source) =>
      textResult(source, {
        title: "OldTitle",
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "stable body", ["OldSection"])],
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const oldChunk = store.getChunks(documentId)[0];
    if (oldChunk === undefined) throw new Error("expected old chunk");
    const oldVectorHash = sha256Hex(oldChunk.embeddingText);

    parser.result = (source) =>
      textResult(source, {
        title: "NewTitle",
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "stable body", ["NewSection"])],
      });
    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'title switch commit boom');
      END;
    `);
    await expect(engine.addDocuments(file, { force: true })).rejects.toBeInstanceOf(StorageError);
    expect(store.getChunks(documentId)).toEqual([oldChunk]);
    expect(store.getDocument(documentId)?.title).toBe("OldTitle");
    expect(vectorStore.points.size).toBe(1);
    expect([...vectorStore.points.values()][0]?.vectorHash).toBe(oldVectorHash);
    db.exec("DROP TRIGGER fail_manifest_update");

    const replaced = await engine.addDocuments(file, { force: true });
    expect(replaced.ingested).toBe(1);
    const newChunk = store.getChunks(documentId)[0];
    if (newChunk === undefined) throw new Error("expected new chunk");
    const newVectorHash = sha256Hex(newChunk.embeddingText);
    expect(newVectorHash).not.toBe(oldVectorHash);
    expect(newChunk.contentHash).toBe(oldChunk.contentHash);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash)).toEqual([
      newVectorHash,
    ]);
    expect(vectorStore.calls.delete.at(-1)).toEqual([
      { documentId, chunkId: oldChunk.id, vectorHash: oldVectorHash },
    ]);
  });

  it("keeps the old version intact and cleans new vector points when a replacement commit fails", async () => {
    const file = writeInput("version-fail.pdf", "version-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "old apples content", ["Old"])],
      });
    const first = await engine.addDocuments(file);
    const oldId = first.items[0]?.documentId;
    if (oldId === undefined) throw new Error("expected old document id");
    const oldDoc = store.getDocument(oldId);
    const oldChunks = store.getChunks(oldId);
    const oldManifest = store.getManifest();
    const oldPoints = [...vectorStore.points.values()].map((point) => ({ ...point }));

    writeFileSync(file, "version-v2-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "new bananas content", ["New"])],
      });
    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'replacement commit boom');
      END;
    `);
    await expect(engine.addDocuments(file)).rejects.toBeInstanceOf(StorageError);

    expect(store.getDocument(oldId)).toEqual(oldDoc);
    expect(store.getChunks(oldId)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(vectorStore.points.size).toBe(oldChunks.length);
    expect([...vectorStore.points.values()].map((point) => point.vectorHash).sort()).toEqual(
      oldPoints.map((point) => point.vectorHash).sort(),
    );
    expect(store.getDocumentBySourcePath(file)?.id).toBe(oldId);
    const failedNewId = makeDocumentId(sha256Hex(readFileSync(file)));
    expect(failedNewId).not.toBe(oldId);
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", failedNewId))).toBe(
      false,
    );
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "assets", failedNewId))).toBe(
      false,
    );
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", oldId))).toBe(true);
    db.exec("DROP TRIGGER fail_manifest_update");

    const retried = await engine.addDocuments(file);
    const newId = retried.items[0]?.documentId;
    if (newId === undefined) throw new Error("expected new document id");
    expect(newId).not.toBe(oldId);
    expect(store.getDocument(oldId)).toBeNull();
    expect(store.getDocument(newId)).toMatchObject({ version: 2, sourcePath: file });
    expect(store.getDocumentBySourcePath(file)?.id).toBe(newId);
  });

  it("surfaces old-version vector cleanup failures after a replacement commit", async () => {
    const file = writeInput("version-vector-fail.pdf", "vector-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "old vector content")],
      });
    const first = await engine.addDocuments(file);
    const oldId = first.items[0]?.documentId;
    if (oldId === undefined) throw new Error("expected old document id");
    const oldChunkCount = store.getChunks(oldId).length;

    writeFileSync(file, "vector-v2-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "new vector content")],
      });
    const cause = new VectorStoreError("delete old failed", {
      code: "operation_failed",
      retryable: false,
    });
    vectorStore.deleteError = cause;
    const error = await engine.addDocuments(file).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VectorStoreError);
    expect((error as VectorStoreError).code).toBe("cleanup_failed");
    expect((error as VectorStoreError).retryable).toBe(false);
    expect((error as VectorStoreError).cause).toBe(cause);

    expect(store.getDocument(oldId)).toBeNull();
    const newDoc = store.getDocumentBySourcePath(file);
    expect(newDoc?.id).not.toBe(oldId);
    expect(newDoc?.version).toBe(2);
    expect(store.getChunks(newDoc?.id ?? "")).toHaveLength(1);
    expect(vectorStore.points.size).toBe(oldChunkCount + 1);
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", oldId))).toBe(false);
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", newDoc?.id ?? ""))).toBe(
      true,
    );
  });

  it("attempts artifact cleanup for every replaced document even after one artifact error", async () => {
    const attempted: string[] = [];
    const fakeArtifacts = {
      removeDocumentArtifacts(documentId: string): void {
        attempted.push(documentId);
        if (documentId === "doc-first") {
          throw new StorageError("first artifact removal failed", { code: "artifact_error" });
        }
      },
    } as unknown as ArtifactStore;
    const error = await cleanupReplacedDocuments(
      fakeArtifacts,
      vectorStore,
      [],
      ["doc-first", "doc-second"],
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StorageError);
    expect((error as StorageError).code).toBe("artifact_error");
    expect(attempted).toEqual(["doc-first", "doc-second"]);
  });

  it("surfaces artifact cleanup failures explicitly after a replacement commit", async () => {
    const file = writeInput("artifact-fail.pdf", "artifact-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "old artifact content")],
      });
    const first = await engine.addDocuments(file);
    const oldId = first.items[0]?.documentId;
    if (oldId === undefined) throw new Error("expected old document id");

    writeFileSync(file, "artifact-v2-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "new artifact content")],
      });
    const originalRemove = artifacts.removeDocumentArtifacts.bind(artifacts);
    let failedId: string | null = null;
    artifacts.removeDocumentArtifacts = (documentId: string): void => {
      failedId = documentId;
      throw new StorageError("artifact cleanup failed", { code: "artifact_error" });
    };
    const error = await engine.addDocuments(file).catch((caught: unknown) => caught);
    artifacts.removeDocumentArtifacts = originalRemove;

    expect(error).toBeInstanceOf(StorageError);
    expect((error as StorageError).code).toBe("artifact_error");
    expect(failedId).toBe(oldId);
    const newDoc = store.getDocumentBySourcePath(file);
    expect(newDoc?.id).not.toBe(oldId);
    expect(newDoc?.version).toBe(2);
    expect(store.getDocument(oldId)).toBeNull();
    expect(existsSync(path.join(artifacts.dataDir, "artifacts", "sources", newDoc?.id ?? ""))).toBe(
      true,
    );
  });

  it("preserves existing artifacts when a same-document force commit fails", async () => {
    const file = writeInput("force-fail.pdf", "force-v1-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "force old content")],
      });
    const first = await engine.addDocuments(file);
    const documentId = first.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const sourceArtifact = path.join(artifacts.dataDir, "artifacts", "sources", documentId);
    expect(existsSync(sourceArtifact)).toBe(true);

    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, "force new content")],
      });
    db.exec(`
      CREATE TRIGGER fail_force_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'force commit boom');
      END;
    `);
    await expect(engine.addDocuments(file, { force: true })).rejects.toBeInstanceOf(StorageError);
    expect(existsSync(sourceArtifact)).toBe(true);
    expect(store.getDocument(documentId)?.version).toBe(1);
    expect(store.getChunks(documentId).map((chunk) => chunk.text)).toEqual(["force old content"]);
    db.exec("DROP TRIGGER fail_force_manifest_update");
  });
});
