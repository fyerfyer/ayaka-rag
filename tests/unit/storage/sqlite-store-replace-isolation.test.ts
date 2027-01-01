import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBlockId, sha256Hex } from "../../../src/domain/ids.js";
import { StorageError } from "../../../src/errors.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { Db } from "../../../src/storage/sqlite.js";
import {
  commitDoc,
  createSqliteStoreHarness,
  ftsRows,
  makeBlock,
  makeCell,
  makeChunk,
  makeDoc,
  makeInput,
  makeTable,
} from "./sqlite-store-helpers.js";

const harness = createSqliteStoreHarness();

let dbPath: string;
let db: Db;
let store: EvidenceStore;

describe("openDatabase", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    dbPath = ctx.dbPath;
    db = ctx.db;
    store = ctx.store;
  });

  afterEach(() => harness.cleanup());

  it("replaces different documents by replaceDocumentIds in one transaction", () => {
    const oldDoc = makeDoc("doc-old-version", {
      version: 1,
      sourcePath: "/tmp/same-path.pdf",
      sourceHash: sha256Hex("old-content"),
    });
    const oldChunks = [makeChunk(oldDoc.id, 0, "old alpha"), makeChunk(oldDoc.id, 1, "old beta")];
    commitDoc(store, oldDoc, oldChunks);

    const newDoc = makeDoc("doc-new-version", {
      version: 2,
      sourcePath: "/tmp/same-path.pdf",
      sourceHash: sha256Hex("new-content"),
    });
    const newChunk = makeChunk(newDoc.id, 0, "new gamma");
    const result = store.commitDocument({
      ...makeInput(newDoc, [newChunk]),
      replaceDocumentIds: [oldDoc.id],
    });

    expect(result.replaced).toBe(true);
    expect(result.oldChunks).toEqual([]);
    expect(result.replacedOldChunks).toEqual(
      oldChunks.map((chunk) => ({
        documentId: oldDoc.id,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      })),
    );
    expect(result.replacedDocumentIds).toEqual([oldDoc.id]);
    expect(result.manifest.counts).toEqual({ documents: 1, chunks: 1 });
    expect(store.getDocument(oldDoc.id)).toBeNull();
    expect(store.getDocument(newDoc.id)).toEqual(newDoc);
    expect(store.getDocumentBySourcePath("/tmp/same-path.pdf")).toEqual(newDoc);
    expect(store.getChunks(oldDoc.id)).toEqual([]);
    expect(store.getChunks(newDoc.id)).toEqual([newChunk]);
    expect(store.counts()).toMatchObject({ documents: 1, chunks: 1 });
    expect(ftsRows(db).map((row) => row.document_id)).toEqual([newDoc.id]);
  });

  it("replaces a document and reports old chunk ids plus updated manifest counts", () => {
    const doc = makeDoc("doc-replace-commit", { title: "Version One" });
    const firstChunks = [
      makeChunk(doc.id, 0, "first alpha"),
      makeChunk(doc.id, 1, "first beta", { sectionPath: ["Old", "Path"] }),
    ];
    const firstResult = store.commitDocument(
      makeInput(doc, firstChunks, {
        tables: [makeTable("t-first", doc.id, makeBlockId(doc.id, 0, 0), 0)],
        cells: [makeCell("t-first", doc.id, 0, 0)],
      }),
    );
    expect(firstResult.replaced).toBe(false);
    expect(firstResult.oldChunks).toEqual([]);
    expect(firstResult.manifest.counts).toEqual({ documents: 1, chunks: 2 });

    const updatedDoc = makeDoc(doc.id, { title: "Version Two", metadata: { revised: true } });
    const newChunk = makeChunk(doc.id, 0, "second gamma");
    const secondResult = store.commitDocument(
      makeInput(updatedDoc, [newChunk], {
        blocks: [makeBlock(doc.id, 0, 0, { text: "new block" })],
      }),
    );

    expect(secondResult.replaced).toBe(true);
    expect(secondResult.oldChunks).toEqual(
      firstChunks.map((chunk) => ({
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      })),
    );
    expect(secondResult.manifest.counts).toEqual({ documents: 1, chunks: 1 });
    expect(secondResult.manifest.indexVersion).not.toBe(firstResult.manifest.indexVersion);
    expect(secondResult.manifest.chunkHash).toBe(store.chunkHash());
    expect(store.getDocument(doc.id)).toEqual(updatedDoc);
    expect(store.getBlocks(doc.id).map((block) => block.text)).toEqual(["new block"]);
    expect(store.getTables(doc.id)).toEqual([]);
    expect(store.getAllTableCells()).toEqual([]);
    expect(store.getChunks(doc.id)).toEqual([newChunk]);
    expect(ftsRows(db)).toEqual([
      {
        chunk_id: newChunk.id,
        document_id: doc.id,
        text: "second gamma",
        doc_title: "version two doc replace commit pdf tmp sources doc replace commit pdf",
      },
    ]);
    expect(store.getManifest()).toEqual(secondResult.manifest);

    const secondDoc = makeDoc("doc-second");
    const thirdResult = store.commitDocument(
      makeInput(secondDoc, [makeChunk(secondDoc.id, 0, "other content")]),
    );
    expect(thirdResult.replaced).toBe(false);
    expect(thirdResult.oldChunks).toEqual([]);
    expect(thirdResult.manifest.counts).toEqual({ documents: 2, chunks: 2 });
    expect(store.getManifest()?.counts).toEqual({ documents: 2, chunks: 2 });
  });

  it("keeps uncommitted writes invisible to a second connection and visible after commit", () => {
    const doc = makeDoc("doc-visible", { title: "Committed Title" });
    const originalChunk = makeChunk(doc.id, 0, "visible baseline");
    store.commitDocument(makeInput(doc, [originalChunk]));

    const readerDb = new Database(dbPath);
    const reader = new EvidenceStore(readerDb);
    try {
      expect(reader.getDocument(doc.id)?.title).toBe("Committed Title");
      expect(reader.getChunks(doc.id)).toHaveLength(1);

      const uncommittedDoc = makeDoc("doc-uncommitted");
      db.exec("BEGIN IMMEDIATE");
      try {
        store.upsertDocument(uncommittedDoc);
        db.prepare("UPDATE documents SET title = ? WHERE id = ?").run("Uncommitted Title", doc.id);
        db.prepare("DELETE FROM chunks WHERE document_id = ?").run(doc.id);

        expect(store.getDocument(doc.id)?.title).toBe("Uncommitted Title");
        expect(store.getDocument(uncommittedDoc.id)).toEqual(uncommittedDoc);
        expect(store.getChunks(doc.id)).toEqual([]);

        expect(reader.getDocument(doc.id)?.title).toBe("Committed Title");
        expect(reader.getDocument(uncommittedDoc.id)).toBeNull();
        expect(reader.getChunks(doc.id)).toEqual([originalChunk]);
        expect(reader.counts().documents).toBe(1);
        expect(reader.counts().chunks).toBe(1);
      } finally {
        db.exec("ROLLBACK");
      }

      expect(reader.getDocument(doc.id)?.title).toBe("Committed Title");
      expect(reader.getDocument(uncommittedDoc.id)).toBeNull();
      expect(reader.getChunks(doc.id)).toEqual([originalChunk]);

      db.exec("BEGIN IMMEDIATE");
      const committedLater = makeDoc("doc-later");
      try {
        store.upsertDocument(committedLater);
        expect(reader.getDocument(committedLater.id)).toBeNull();
        db.exec("COMMIT");
      } finally {
        if (db.inTransaction) db.exec("ROLLBACK");
      }
      expect(reader.getDocument(committedLater.id)).toEqual(committedLater);
    } finally {
      readerDb.close();
    }
  });

  it("fails fast with StorageError on invalid document versions", () => {
    const doc = makeDoc("doc-bad-version");
    store.upsertDocument(doc);
    for (const invalid of [0, -1, 1.5]) {
      db.prepare("UPDATE documents SET version = ? WHERE id = ?").run(invalid, doc.id);
      expect(() => store.getDocument(doc.id)).toThrow(StorageError);
      try {
        store.getDocument(doc.id);
      } catch (error) {
        expect((error as StorageError).code).toBe("schema_mismatch");
      }
    }
  });

  it("fails fast with StorageError on corrupt JSON columns and manifests", () => {
    const doc = makeDoc("doc-corrupt");
    store.upsertDocument(doc);
    db.prepare("UPDATE documents SET metadata_json = ? WHERE id = ?").run("{not json", doc.id);
    expect(() => store.getDocument(doc.id)).toThrow(StorageError);
    expect(() => store.getDocument(doc.id)).toThrow(/Corrupt JSON/);

    db.prepare("UPDATE documents SET metadata_json = ? WHERE id = ?").run("[]", doc.id);
    expect(() => store.getDocument(doc.id)).toThrow(StorageError);

    for (const corruptUserMetadata of [
      "{not json",
      "[]",
      '{"nested":{"value":1}}',
      '{"__proto__":"x"}',
      '{"invalid key":"x"}',
      "null",
    ]) {
      db.prepare("UPDATE documents SET user_metadata_json = ? WHERE id = ?").run(
        corruptUserMetadata,
        doc.id,
      );
      expect(() => store.getDocument(doc.id)).toThrow(StorageError);
      try {
        store.getDocument(doc.id);
      } catch (error) {
        expect((error as StorageError).code).toBe("schema_mismatch");
      }
    }
    db.prepare("UPDATE documents SET user_metadata_json = ? WHERE id = ?").run("{}", doc.id);

    db.prepare("DELETE FROM index_manifest").run();
    db.prepare("INSERT INTO index_manifest (id, manifest_json, updated_at) VALUES (1, ?, ?)").run(
      "{broken",
      "2026-12-24T00:00:00Z",
    );
    expect(() => store.getManifest()).toThrow(StorageError);

    db.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run("{}");
    expect(() => store.getManifest()).toThrow(StorageError);
  });

  it("lists and replaces all legacy documents sharing one source_path", () => {
    const oldA = makeDoc("doc-legacy-a", {
      version: 1,
      sourcePath: "/tmp/legacy-shared.pdf",
      sourceHash: sha256Hex("legacy-a"),
    });
    const oldB = makeDoc("doc-legacy-b", {
      version: 1,
      sourcePath: "/tmp/legacy-shared.pdf",
      sourceHash: sha256Hex("legacy-b"),
    });
    store.commitDocument(makeInput(oldA, [makeChunk(oldA.id, 0, "legacy a")]));
    store.commitDocument(makeInput(oldB, [makeChunk(oldB.id, 0, "legacy b")]));
    expect(
      store
        .getDocumentsBySourcePath("/tmp/legacy-shared.pdf")
        .map((doc) => doc.id)
        .sort(),
    ).toEqual([oldA.id, oldB.id].sort());

    const newDoc = makeDoc("doc-legacy-new", {
      version: 2,
      sourcePath: "/tmp/legacy-shared.pdf",
      sourceHash: sha256Hex("legacy-new"),
    });
    const result = store.commitDocument({
      ...makeInput(newDoc, [makeChunk(newDoc.id, 0, "legacy new")]),
      replaceDocumentIds: [oldA.id, oldB.id],
    });
    expect(result.replacedDocumentIds).toEqual([oldA.id, oldB.id]);
    expect(result.replacedOldChunks.map((ref) => ref.documentId)).toEqual([oldA.id, oldB.id]);
    expect(store.listDocuments()).toHaveLength(1);
    expect(store.getDocumentBySourcePath("/tmp/legacy-shared.pdf")?.id).toBe(newDoc.id);
  });
});
