import { existsSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IndexNotReadyError,
  IngestLockedError,
  InvalidArgumentError,
  StorageError,
  VectorStoreError,
} from "../../../src/errors.js";
import { ArtifactStore } from "../../../src/storage/artifacts.js";
import { IngestWriteLock } from "../../../src/storage/write-lock.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import type { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createDocumentLifecycleHarness,
  expectError,
  sqliteCounts,
  textResult,
} from "./document-lifecycle-helpers.js";

const harness = createDocumentLifecycleHarness();
const { openRag, writeDoc, submit } = harness;

let tempDir: string;
let dataDir: string;
let parser: FakeParser;
let vectorStore: FakeVectorStore;

describe("document lifecycle and resolution APIs", () => {
  beforeEach(async () => {
    const ctx = await harness.setup();
    tempDir = ctx.tempDir;
    dataDir = ctx.dataDir;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
  });

  afterEach(async () => await harness.cleanup());

  it("deletes by documentId and resolved path, reports missing targets, and transitions the last deletion to empty", async () => {
    const firstPath = writeDoc("a.pdf", "bytes-a");
    const secondPath = writeDoc("b.pdf", "bytes-b");
    parser.result = (source) => textResult(source, `searchable content for ${source.filename}`);
    const instance = await openRag();
    const first = await submit(instance, firstPath);
    const second = await submit(instance, secondPath);
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("expected document ids");
    }
    expect(await instance.getDocument(firstId)).toMatchObject({ version: 1 });
    expect(await instance.getDocument(secondId)).toMatchObject({ version: 1 });
    expect(sqliteCounts(dataDir)).toEqual({ documents: 2, chunks: 2, fts: 2, manifest: 1 });

    const relativeSecondPath = path.relative(process.cwd(), secondPath);
    const missingPath = path.join(tempDir, "missing.pdf");
    const result = await instance.deleteDocuments({
      documentIds: [firstId, "doc-missing"],
      paths: [relativeSecondPath, missingPath],
    });
    expect(result.deleted).toEqual([
      { documentId: firstId, sourcePath: firstPath, version: 1 },
      { documentId: secondId, sourcePath: secondPath, version: 1 },
    ]);
    expect(result.missing).toEqual([
      { kind: "documentId", value: "doc-missing" },
      { kind: "path", value: missingPath },
    ]);

    expect(await instance.getDocument(firstId)).toBeNull();
    expect(await instance.getDocument(secondId)).toBeNull();
    expect(await instance.listDocuments()).toEqual([]);
    expect(vectorStore.points.size).toBe(0);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", firstId))).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", secondId))).toBe(false);
    expect(sqliteCounts(dataDir)).toEqual({ documents: 0, chunks: 0, fts: 0, manifest: 0 });

    const status = await instance.status();
    expect(status.state).toBe("empty");
    expect(status).not.toHaveProperty("manifest");
    expect(status.builtAt).toBeNull();
    expect(status.configuration.embedding.dimension).toBeNull();
    expect(status.indexVersion).toBeNull();
    expect(status.counts.documents).toBe(0);
    expect(status.counts.chunks).toBe(0);
    await expectError(instance.search("searchable"), IndexNotReadyError, "index_missing");
  });

  it("updates manifest, FTS, vectors, and artifacts when deleting one of multiple documents", async () => {
    const firstPath = writeDoc("a.pdf", "bytes-a");
    const secondPath = writeDoc("b.pdf", "bytes-b");
    parser.result = (source) =>
      textResult(
        source,
        source.filename === "a.pdf" ? "alpha zebra apples content" : "beta bananas content",
      );
    const instance = await openRag();
    const first = await submit(instance, firstPath);
    const second = await submit(instance, secondPath);
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined) {
      throw new Error("expected document ids");
    }
    const before = await instance.status();
    const result = await instance.deleteDocuments({ paths: [firstPath] });
    expect(result).toEqual({
      deleted: [{ documentId: firstId, sourcePath: firstPath, version: 1 }],
      missing: [],
    });
    expect(await instance.listDocuments()).toEqual([
      expect.objectContaining({ id: secondId, sourcePath: secondPath, version: 1 }),
    ]);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", firstId))).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", secondId))).toBe(true);
    expect(sqliteCounts(dataDir)).toEqual({ documents: 1, chunks: 1, fts: 1, manifest: 1 });
    expect(vectorStore.points.size).toBe(1);
    expect([...vectorStore.points.values()].every((point) => point.documentId === secondId)).toBe(
      true,
    );

    const status = await instance.status();
    expect(status.state).toBe("ready");
    expect(status.issues).toEqual([]);
    expect(status.counts).toMatchObject({ documents: 1, chunks: 1 });
    expect(status.builtAt).not.toBeNull();
    expect(status.indexVersion).not.toBe(before.indexVersion);
    expect(status.indexVersion).not.toBeNull();

    const remaining = await instance.search("bananas");
    expect(remaining.hits[0]?.citation.documentId).toBe(secondId);
    const removed = await instance.search("zebra");
    expect(removed.hits.every((hit) => hit.citation.documentId !== firstId)).toBe(true);
    expect(removed.hits.some((hit) => hit.content.includes("zebra"))).toBe(false);
  });

  it("deletes duplicate and mixed targets once while preserving missing-target reporting order", async () => {
    const firstPath = writeDoc("dup-a.pdf", "dup-a-bytes");
    const secondPath = writeDoc("dup-b.pdf", "dup-b-bytes");
    const thirdPath = writeDoc("dup-c.pdf", "dup-c-bytes");
    parser.result = (source) =>
      textResult(source, `content for ${source.filename} unique-${source.filename.split(".")[0]}`);
    const instance = await openRag();
    const first = await submit(instance, firstPath);
    const second = await submit(instance, secondPath);
    const third = await submit(instance, thirdPath);
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    const thirdId = third.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined || thirdId === undefined) {
      throw new Error("expected document ids");
    }
    const missingPath = path.join(tempDir, "missing-duplicate.pdf");
    const result = await instance.deleteDocuments({
      documentIds: [firstId, firstId, "doc-missing"],
      paths: [secondPath, firstPath, missingPath, secondPath],
    });
    expect(result.deleted).toEqual([
      { documentId: firstId, sourcePath: firstPath, version: 1 },
      { documentId: secondId, sourcePath: secondPath, version: 1 },
    ]);
    expect(result.missing).toEqual([
      { kind: "documentId", value: "doc-missing" },
      { kind: "path", value: missingPath },
    ]);
    expect(await instance.listDocuments()).toEqual([
      expect.objectContaining({ id: thirdId, sourcePath: thirdPath, version: 1 }),
    ]);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", firstId))).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", secondId))).toBe(false);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", thirdId))).toBe(true);
    expect(sqliteCounts(dataDir)).toEqual({ documents: 1, chunks: 1, fts: 1, manifest: 1 });
    expect(vectorStore.points.size).toBe(1);
    expect([...vectorStore.points.values()][0]?.documentId).toBe(thirdId);
    const status = await instance.status();
    expect(status.state).toBe("ready");
    expect(status.issues).toEqual([]);
    const db = new Database(path.join(dataDir, "ayaka.sqlite3"));
    try {
      expect(
        (
          db
            .prepare("SELECT document_id FROM document_digests ORDER BY document_id")
            .all() as Array<{
            document_id: string;
          }>
        ).map((row) => row.document_id),
      ).toEqual([thirdId]);
      expect(
        (
          db.prepare("SELECT COUNT(*) AS count FROM lexical_projection_rowids").get() as {
            count: number;
          }
        ).count,
      ).toBe(1);
      const projectionState = db
        .prepare("SELECT document_count, chunk_count FROM projection_state WHERE id = 1")
        .get() as { document_count: number; chunk_count: number };
      expect(projectionState).toEqual({ document_count: 1, chunk_count: 1 });
    } finally {
      db.close();
    }
    expect((await instance.search("unique-dup-c")).hits[0]?.citation.documentId).toBe(thirdId);
    for (const query of ["unique-dup-a", "unique-dup-b"]) {
      const result = await instance.search(query);
      expect(result.hits.every((hit) => hit.citation.documentId === thirdId)).toBe(true);
    }
  });

  it("returns only missing entries when no targets exist and requires the ingest write lock", async () => {
    const file = writeDoc("locked.pdf", "locked-bytes");
    parser.result = (source) => textResult(source, "locked apples content");
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");

    const missingOnly = await instance.deleteDocuments({
      documentIds: ["doc-missing"],
      paths: [path.join(tempDir, "missing.pdf")],
    });
    expect(missingOnly).toEqual({
      deleted: [],
      missing: [
        { kind: "documentId", value: "doc-missing" },
        { kind: "path", value: path.join(tempDir, "missing.pdf") },
      ],
    });
    expect(await instance.getDocument(documentId)).not.toBeNull();

    const lock = new IngestWriteLock(dataDir);
    await lock.runExclusive("test-holder", async () => {
      await expectError(
        instance.deleteDocuments({ documentIds: [documentId] }),
        IngestLockedError,
        "ingest_locked",
      );
    });
    const deleted = await instance.deleteDocuments({ documentIds: [documentId] });
    expect(deleted.deleted).toEqual([{ documentId, sourcePath: file, version: 1 }]);
  });

  it("surfaces vector cleanup failures explicitly after the canonical delete", async () => {
    const file = writeDoc("vector-fail.pdf", "vector-bytes");
    parser.result = (source) => textResult(source, "vector failure apples content");
    const instance = await openRag();
    const report = await submit(instance, file);
    const documentId = report.items[0]?.documentId;
    if (documentId === undefined) throw new Error("expected document id");
    const cause = new VectorStoreError("delete failed", {
      code: "operation_failed",
      retryable: false,
    });
    vectorStore.deleteError = cause;

    const error = await expectError(
      instance.deleteDocuments({ documentIds: [documentId] }),
      VectorStoreError,
      "cleanup_failed",
    );
    expect((error as VectorStoreError).retryable).toBe(false);
    expect(error.cause).toBe(cause);
    expect(await instance.getDocument(documentId)).toBeNull();
    expect(existsSync(path.join(dataDir, "artifacts", "sources", documentId))).toBe(false);
    expect(sqliteCounts(dataDir)).toEqual({ documents: 0, chunks: 0, fts: 0, manifest: 0 });
    vectorStore.deleteError = null;
    await expectError(instance.repairIndex(), IndexNotReadyError, "index_missing");
  });

  it("cleans up remaining artifacts when one artifact removal fails and surfaces artifact_error", async () => {
    const firstPath = writeDoc("artifact-fail-a.pdf", "artifact-fail-a");
    const secondPath = writeDoc("artifact-fail-b.pdf", "artifact-fail-b");
    parser.result = (source) => textResult(source, `artifact failure content ${source.filename}`);
    const instance = await openRag();
    const first = await submit(instance, firstPath);
    const second = await submit(instance, secondPath);
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined) throw new Error("expected document ids");

    const originalRemove = ArtifactStore.prototype.removeDocumentArtifacts;
    const attempted: string[] = [];
    ArtifactStore.prototype.removeDocumentArtifacts = function (documentId: string): void {
      attempted.push(documentId);
      if (documentId === firstId) {
        throw new StorageError("cannot remove artifacts", { code: "artifact_error" });
      }
      originalRemove.call(this, documentId);
    };
    try {
      const error = await expectError(
        instance.deleteDocuments({ documentIds: [firstId, secondId] }),
        StorageError,
        "artifact_error",
      );
      expect(error).toBeInstanceOf(StorageError);
    } finally {
      ArtifactStore.prototype.removeDocumentArtifacts = originalRemove;
    }
    expect(attempted).toEqual([firstId, secondId]);
    expect(existsSync(path.join(dataDir, "artifacts", "sources", secondId))).toBe(false);
    expect(await instance.listDocuments()).toEqual([]);
    expect(sqliteCounts(dataDir)).toEqual({ documents: 0, chunks: 0, fts: 0, manifest: 0 });
  });

  it("reconciles orphaned vectors with repairIndex after a non-last deletion cleanup failure", async () => {
    const firstPath = writeDoc("repair-a.pdf", "repair-a");
    const secondPath = writeDoc("repair-b.pdf", "repair-b");
    parser.result = (source) => textResult(source, `repair cleanup content ${source.filename}`);
    const instance = await openRag();
    const first = await submit(instance, firstPath);
    const second = await submit(instance, secondPath);
    const firstId = first.items[0]?.documentId;
    const secondId = second.items[0]?.documentId;
    if (firstId === undefined || secondId === undefined) throw new Error("expected document ids");
    const cause = new VectorStoreError("delete failed", {
      code: "operation_failed",
      retryable: false,
    });
    vectorStore.deleteError = cause;
    await expectError(
      instance.deleteDocuments({ documentIds: [firstId] }),
      VectorStoreError,
      "cleanup_failed",
    );
    expect(await instance.getDocument(firstId)).toBeNull();
    expect(await instance.getDocument(secondId)).not.toBeNull();
    expect(vectorStore.points.size).toBe(2);
    vectorStore.deleteError = null;

    const beforeStatus = await instance.status();
    expect(beforeStatus.state).toBe("not_ready");
    expect(beforeStatus.issues.map((issue) => issue.code)).toContain("vector_count_mismatch");
    const repair = await instance.repairIndex();
    expect(repair).toMatchObject({
      expectedPoints: 1,
      existingPoints: 2,
      orphanPointsDeleted: 1,
      missingPointsReembedded: 0,
    });
    expect(vectorStore.points.size).toBe(1);
    expect([...vectorStore.points.values()][0]?.documentId).toBe(secondId);
    expect((await instance.status()).state).toBe("ready");
  });

  it("validates delete targets strictly", async () => {
    const instance = await openRag();
    const invalidTargets: unknown[] = [
      undefined,
      null,
      [],
      {},
      { documentIds: [] },
      { paths: [] },
      { documentIds: [], paths: [] },
      { documentIds: "doc-1" },
      { paths: "a.pdf" },
      { documentIds: [1] },
      { documentIds: [""] },
      { paths: [""] },
      { paths: ["   "] },
      { unknown: ["x"] },
      { documentIds: ["doc-1"], extra: true },
    ];
    for (const targets of invalidTargets) {
      await expectError(instance.deleteDocuments(targets as never), InvalidArgumentError);
    }
  });
});
