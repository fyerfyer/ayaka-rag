import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBlockId, makeChunkId, sha256Hex } from "../../../src/domain/ids.js";
import type { IngestEvent } from "../../../src/domain/ingest.js";
import { VectorStoreError } from "../../../src/errors.js";
import { getChunkingHash } from "../../../src/indexing/chunking/index.js";
import type { IngestionEngine } from "../../../src/ingestion/engine.js";
import type { ArtifactStore } from "../../../src/storage/artifacts.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { type Db, LEXICAL_TABLE_NAME } from "../../../src/storage/sqlite.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createIngestionEngineHarness,
  makeTextBlock,
  requireString,
  textResult,
} from "./ingestion-engine-helpers.js";

const harness = createIngestionEngineHarness();
const { makeEngine, writeInput } = harness;

let tempDir: string;
let dataDir: string;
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
    tempDir = ctx.tempDir;
    dataDir = ctx.dataDir;
    db = ctx.db;
    store = ctx.store;
    artifacts = ctx.artifacts;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
    engine = ctx.engine;
  });

  afterEach(() => harness.cleanup());

  it("discovers directories deterministically, skips hidden/unsupported entries, dedupes, and reports failures", async () => {
    const a = writeInput("dir/a.pdf", "alpha-bytes");
    const b = writeInput("dir/b.pdf", "beta-bytes");
    const c = writeInput("dir/sub/c.pdf", "gamma-bytes");
    writeInput("dir/notes.txt", "unsupported-in-dir");
    writeInput("dir/.hidden.pdf", "hidden");
    writeInput("dir/.hidden-dir/secret.pdf", "hidden-dir");
    const explicitUnsupported = writeInput("dir/explicit.txt", "explicit");

    parser.supportedExtensions = [".pdf"];
    parser.result = (source) => {
      const pageCount = source.filename === "c.pdf" ? 2 : 1;
      return textResult(source, {
        title: `Doc ${source.filename}`,
        pages: pageCount,
        blocks: (documentId) => [
          makeTextBlock(documentId, pageCount === 2 ? 2 : 1, 0, `Text for ${source.filename}`, [
            "Body",
          ]),
        ],
      });
    };

    const events: IngestEvent[] = [];
    const report = await engine.addDocuments(
      [path.join(tempDir, "inputs", "dir"), a, explicitUnsupported],
      { progress: (event) => events.push(event) },
    );

    expect(report.total).toBe(4);
    expect(report.ingested).toBe(3);
    expect(report.skipped).toBe(0);
    expect(report.failed).toBe(1);
    expect(report.items.map((item) => item.path)).toEqual([a, b, c, explicitUnsupported]);
    expect(report.items.map((item) => item.status)).toEqual([
      "ingested",
      "ingested",
      "ingested",
      "failed",
    ]);

    const failedItem = report.items[3];
    if (failedItem === undefined) throw new Error("expected failed item");
    expect(failedItem.status).toBe("failed");
    expect(failedItem.error).toEqual({
      stage: "discover",
      code: "unsupported_source",
      message: expect.stringContaining("explicit.txt"),
      retryable: false,
    });
    expect(failedItem.documentId).toBeUndefined();

    for (const item of report.items.slice(0, 3)) {
      expect(item).toMatchObject({
        status: "ingested",
        parserVersion: "fake-parser-1",
        cacheHit: false,
        chunkCount: 1,
      });
      expect(item.documentId).toMatch(/^doc-/);
      expect(item.sourceHash).toBe(sha256Hex(readFileSync(item.path)));
      const documentId = requireString(item.documentId, "documentId");
      const document = store.getDocument(documentId);
      expect(document).not.toBeNull();
      expect(document?.sourcePath).toBe(item.path);
      expect(document?.parserFingerprint).toBeTruthy();
      expect(document?.filename).toBe(path.basename(item.path));
      const artifactPath = path.join(
        dataDir,
        "artifacts",
        "sources",
        documentId,
        path.basename(item.path),
      );
      expect(existsSync(artifactPath)).toBe(true);
      expect(readFileSync(artifactPath, "utf8")).toBe(readFileSync(item.path, "utf8"));
    }
    expect(report.items[2]?.pageCount).toBe(2);
    expect(report.indexVersion).toBe(store.getManifest()?.indexVersion);

    expect(events[0]).toEqual({ type: "discover", total: 4 });
    const started = events.filter(
      (event): event is Extract<IngestEvent, { type: "file"; status: "started" }> =>
        event.type === "file" && event.status === "started",
    );
    expect(started).toHaveLength(3);
    expect(started.every((event) => event.stage === "parse")).toBe(true);
    expect(events.filter((event) => event.type === "file" && event.status === "done")).toHaveLength(
      3,
    );
    expect(
      events.filter((event) => event.type === "file" && event.status === "failed"),
    ).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "file",
      status: "failed",
      path: explicitUnsupported,
    });
    const terminal = events.flatMap((event) =>
      event.type === "file" && event.status !== "started" ? [event.path] : [],
    );
    expect(terminal).toEqual([a, b, c, explicitUnsupported]);

    expect(parser.parseCalls).toHaveLength(3);
    expect(parser.parseCalls.map((call) => call.source.path).sort()).toEqual([a, b, c].sort());
    for (const call of parser.parseCalls) {
      expect(call.context?.cacheDir).toBe(artifacts.parseCacheDir);
      expect(call.context?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it("embeds chunks and upserts in batches with deterministic payloads and progress events", async () => {
    const file = writeInput("five.pdf", "five-bytes");
    parser.result = (source) =>
      textResult(source, {
        pages: 2,
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first block", ["S1"]),
          makeTextBlock(documentId, 1, 1, "second block", ["S2"]),
          makeTextBlock(documentId, 1, 2, "third block", ["S3"]),
          makeTextBlock(documentId, 2, 0, "fourth block", ["S4"]),
          makeTextBlock(documentId, 2, 1, "fifth block", ["S5"]),
        ],
      });
    const batchEngine = makeEngine({ upsertBatchSize: 2 });
    const events: IngestEvent[] = [];
    const report = await batchEngine.addDocuments(file, {
      progress: (event) => events.push(event),
    });

    const item = report.items[0];
    if (item === undefined) throw new Error("expected item");
    expect(item).toMatchObject({
      path: file,
      status: "ingested",
      chunkCount: 5,
      pageCount: 2,
      blockCount: 5,
      cacheHit: false,
    });
    const documentId = requireString(item.documentId, "documentId");

    expect(vectorStore.calls.ensureCollection).toEqual([
      { name: "fake_chunks", dimension: 4, distance: "cosine" },
    ]);
    expect(vectorStore.calls.upsert.map((batch) => batch.length)).toEqual([2, 2, 1]);
    expect(embedder.calls).toHaveLength(1);
    expect(embedder.calls[0]?.texts).toHaveLength(5);

    const progress = events.filter(
      (event): event is Extract<IngestEvent, { type: "progress" }> => event.type === "progress",
    );
    expect(progress).toEqual([
      { type: "progress", path: file, stage: "embed", completed: 5, total: 5 },
      { type: "progress", path: file, stage: "upsert", completed: 2, total: 5 },
      { type: "progress", path: file, stage: "upsert", completed: 4, total: 5 },
      { type: "progress", path: file, stage: "upsert", completed: 5, total: 5 },
    ]);

    const record = vectorStore.calls.upsert[0]?.[0];
    expect(record).toMatchObject({
      documentId,
      chunkId: makeChunkId(documentId, 0),
      payload: {
        documentId,
        chunkId: makeChunkId(documentId, 0),
        chunkType: "text",
        pages: [1],
        chunkIndex: 0,
        sectionPath: ["S1"],
        blockIds: [makeBlockId(documentId, 1, 0)],
        tableId: null,
        rowIndex: null,
        cellIds: [],
        headerPath: [],
        unit: "",
      },
    });
    expect(record?.vector).toHaveLength(4);
    expect(vectorStore.calls.upsert[1]?.[1]?.payload.pages).toEqual([2]);

    expect(store.getChunks(documentId)).toHaveLength(5);
    const manifest = store.getManifest();
    expect(manifest?.counts).toEqual({ documents: 1, chunks: 5 });
    expect(manifest?.chunkingHash).toBe(getChunkingHash());
    expect(manifest?.embedding).toEqual({
      model: "fake-embed",
      normalize: true,
      dimension: 4,
      maxInputChars: 12_000,
      queryPrefix: "",
      documentPrefix: "",
    });
    expect(embedder.calls.map((call) => call.kind)).toEqual(["document"]);
  });

  it("skips already-ingested documents, replaces on force, and reports cleanup failures", async () => {
    const file = writeInput("replace.pdf", "replaceable");
    let chunkTexts = ["one", "two", "three"];
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          chunkTexts.map((text, index) => makeTextBlock(documentId, 1, index, text, [`S${index}`])),
      });

    const first = await engine.addDocuments(file);
    const firstItem = first.items[0];
    if (firstItem === undefined) throw new Error("expected item");
    expect(firstItem).toMatchObject({ status: "ingested", chunkCount: 3 });
    const documentId = requireString(firstItem.documentId, "documentId");
    expect(parser.parseCalls).toHaveLength(1);
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.points.size).toBe(3);
    const originalVersion = first.indexVersion;

    const events: IngestEvent[] = [];
    const second = await engine.addDocuments(file, {
      progress: (event) => events.push(event),
    });
    expect(second).toMatchObject({ total: 1, ingested: 0, skipped: 1, failed: 0 });
    expect(second.items[0]).toEqual({
      path: file,
      status: "skipped",
      documentId,
      cacheHit: true,
      reason: "already_ingested",
    });
    expect(second.indexVersion).toBe(originalVersion);
    expect(parser.parseCalls).toHaveLength(1);
    expect(embedder.calls).toHaveLength(1);
    expect(store.counts().chunks).toBe(3);
    expect(events.filter((event) => event.type === "file" && event.status === "skipped")).toEqual([
      { type: "file", path: file, status: "skipped", documentId },
    ]);

    chunkTexts = ["one rewritten", "two rewritten"];
    const third = await engine.addDocuments(file, { force: true });
    expect(third.items[0]).toMatchObject({
      status: "ingested",
      chunkCount: 2,
      documentId,
    });
    expect(store.getChunks(documentId).map((chunk) => chunk.text)).toEqual([
      "one rewritten",
      "two rewritten",
    ]);
    expect(store.counts().chunks).toBe(2);
    const deletedAfterForce = vectorStore.calls.delete[0] ?? [];
    expect(deletedAfterForce.map((ref) => ref.chunkId).sort()).toEqual(
      [0, 1, 2].map((index) => makeChunkId(documentId, index)),
    );
    expect(deletedAfterForce.every((ref) => ref.vectorHash.length === 64)).toBe(true);
    expect(vectorStore.points.size).toBe(2);
    expect(store.getManifest()?.counts).toEqual({ documents: 1, chunks: 2 });

    vectorStore.deleteError = new Error("delete failed");
    chunkTexts = ["only one"];
    let cleanupError: unknown;
    try {
      await engine.addDocuments(file, { force: true });
    } catch (error) {
      cleanupError = error;
    }
    expect(cleanupError).toBeInstanceOf(VectorStoreError);
    if (!(cleanupError instanceof VectorStoreError)) throw new Error("expected VectorStoreError");
    expect(cleanupError.code).toBe("cleanup_failed");
    expect(cleanupError.retryable).toBe(false);
    expect(cleanupError.cause).toBe(vectorStore.deleteError);
    expect(store.getChunks(documentId).map((chunk) => chunk.text)).toEqual(["only one"]);
    expect(store.getManifest()?.counts).toEqual({ documents: 1, chunks: 1 });
    const deletedAfterCleanupFailure = vectorStore.calls.delete.at(-1) ?? [];
    expect(deletedAfterCleanupFailure.map((ref) => ref.chunkId).sort()).toEqual(
      [0, 1].map((index) => makeChunkId(documentId, index)),
    );
    expect(deletedAfterCleanupFailure.every((ref) => ref.vectorHash.length === 64)).toBe(true);
    // New content-addressed point committed; failed cleanup leaves the two old points behind.
    expect(vectorStore.points.size).toBe(3);
    const ftsRows = db.prepare(`SELECT COUNT(*) AS count FROM ${LEXICAL_TABLE_NAME}`).get() as {
      count: number;
    };
    expect(ftsRows.count).toBe(1);
  });
});
