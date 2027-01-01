import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeBlockId, stableHashWithLength } from "../../../src/domain/ids.js";
import { IndexNotReadyError, StorageError } from "../../../src/errors.js";
import type { CommitDocumentInput, EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { Db } from "../../../src/storage/sqlite.js";
import {
  createSqliteStoreHarness,
  ftsRows,
  makeBlock,
  makeCell,
  makeChunk,
  makeDoc,
  makeInput,
  makePage,
  makeTable,
} from "./sqlite-store-helpers.js";

const harness = createSqliteStoreHarness();

let db: Db;
let store: EvidenceStore;

describe("openDatabase", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    db = ctx.db;
    store = ctx.store;
  });

  afterEach(() => harness.cleanup());

  it("commits a document atomically with FTS projection, metadata, and manifest", () => {
    const doc = makeDoc("doc-commit");
    const chunks = [
      makeChunk(doc.id, 0, "First chunk text", {
        sectionPath: ["Intro", "Details"],
        contentHash: "hash-0",
      }),
      makeChunk(doc.id, 1, "Second chunk text", {
        sectionPath: ["Intro"],
        contentHash: "hash-1",
      }),
    ];
    const result = store.commitDocument(makeInput(doc, chunks));

    expect(result.replaced).toBe(false);
    expect(result.oldChunks).toEqual([]);
    expect(result.manifest.manifestVersion).toBe(1);
    expect(result.manifest.counts).toEqual({ documents: 1, chunks: 2 });
    expect(result.manifest.lexical).toEqual({
      backend: "fts5_word_bm25",
      tokenizer: "porter unicode61",
      k1: 1.2,
      b: 0.75,
    });
    expect(result.manifest.corpusHash).toBe(store.corpusHash());
    expect(result.manifest.chunkHash).toBe(store.chunkHash());
    expect(result.manifest.denseTextHash).toBe(store.denseTextHash());
    expect(result.manifest.chunkingHash).toBe("chunking-hash-v1");
    expect(result.manifest.indexVersion).toBe(
      stableHashWithLength(
        32,
        "embed-model",
        "qdrant",
        "ayaka_chunks",
        result.manifest.corpusHash,
        result.manifest.chunkHash,
        result.manifest.denseTextHash,
        "chunking-hash-v1",
        4,
        "fts5_word_bm25",
        "porter unicode61",
      ),
    );
    expect(result.manifest.builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(store.getManifest()).toEqual(result.manifest);

    const rows = ftsRows(db);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      chunk_id: chunks[0]?.id ?? "",
      document_id: doc.id,
      text: "first chunk text",
      doc_title: "title doc commit doc commit pdf tmp sources doc commit pdf",
    });
    expect(rows[1]?.text).toBe("second chunk text");
    const meta = db
      .prepare(
        "SELECT backend, tokenizer, k1, b, chunk_hash, row_count FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as {
      backend: string;
      tokenizer: string;
      k1: number;
      b: number;
      chunk_hash: string;
      row_count: number;
    };
    expect(meta.backend).toBe("fts5_word_bm25");
    expect(meta.tokenizer).toBe("porter unicode61");
    expect(meta.k1).toBe(1.2);
    expect(meta.b).toBe(0.75);
    expect(meta.chunk_hash).toBe(store.chunkHash());
    expect(meta.row_count).toBe(2);
    const mapping = db
      .prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id")
      .all() as Array<{ chunk_id: string; rowid: number }>;
    expect(mapping.map((row) => row.chunk_id).sort()).toEqual(
      chunks.map((chunk) => chunk.id).sort(),
    );
    expect(new Set(mapping.map((row) => row.rowid)).size).toBe(2);
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM document_digests").get() as { count: number })
        .count,
    ).toBe(1);
    const digest = db
      .prepare("SELECT chunk_count FROM document_digests WHERE document_id = ?")
      .get(doc.id) as { chunk_count: number };
    expect(digest.chunk_count).toBe(2);
  });

  it("rolls back document, children, FTS, and manifest when commitDocument fails", () => {
    const doc = makeDoc("doc-atomic", { title: "Original Title" });
    const oldChunks = [
      makeChunk(doc.id, 0, "original alpha"),
      makeChunk(doc.id, 1, "original beta"),
    ];
    const oldTable = makeTable("t-atomic-old", doc.id, makeBlockId(doc.id, 0, 0), 0);
    const oldCell = makeCell(oldTable.id, doc.id, 0, 0, { text: "old cell" });
    store.commitDocument(makeInput(doc, oldChunks, { tables: [oldTable], cells: [oldCell] }));

    const oldDoc = store.getDocument(doc.id);
    const oldPages = store.getPages(doc.id);
    const oldBlocks = store.getBlocks(doc.id);
    const oldTables = store.getTables(doc.id);
    const oldCells = store.getAllTableCells();
    const oldChunkRows = store.getChunks(doc.id);
    const oldManifest = store.getManifest();
    const oldFts = ftsRows(db);
    const oldMeta = db
      .prepare(
        "SELECT chunk_hash, row_count, updated_at FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as { chunk_hash: string; row_count: number; updated_at: string };
    const oldMapping = db
      .prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id")
      .all();
    const oldDigests = db
      .prepare(
        "SELECT document_id, corpus_digest, chunk_digest, dense_digest, chunk_count FROM document_digests ORDER BY document_id",
      )
      .all();
    const oldProjectionState = db.prepare("SELECT * FROM projection_state WHERE id = 1").get();
    const oldCounts = store.counts();

    const updatedDoc = makeDoc(doc.id, { title: "Broken New Title", metadata: { bad: true } });
    const newTable = makeTable("t-atomic-new", doc.id, makeBlockId(doc.id, 0, 0), 0, {
      caption: "new caption",
    });
    const newCell = makeCell(newTable.id, doc.id, 0, 0, { text: "new cell" });
    const brokenChunks = [
      makeChunk(doc.id, 0, "replacement alpha"),
      makeChunk(doc.id, 0, "replacement beta", { id: "c-atomic-duplicate-00001" }),
    ];
    const brokenInput = makeInput(updatedDoc, brokenChunks, {
      pages: [makePage(doc.id, 0, { width: 1, height: 1 })],
      blocks: [makeBlock(doc.id, 0, 0, { text: "broken block" })],
      tables: [newTable],
      cells: [newCell],
    });

    expect(() => store.commitDocument(brokenInput)).toThrow(StorageError);

    expect(store.getDocument(doc.id)).toEqual(oldDoc);
    expect(store.getPages(doc.id)).toEqual(oldPages);
    expect(store.getBlocks(doc.id)).toEqual(oldBlocks);
    expect(store.getTables(doc.id)).toEqual(oldTables);
    expect(store.getAllTableCells()).toEqual(oldCells);
    expect(store.getChunks(doc.id)).toEqual(oldChunkRows);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(ftsRows(db)).toEqual(oldFts);
    expect(
      db
        .prepare(
          "SELECT chunk_hash, row_count, updated_at FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
        )
        .get(),
    ).toEqual(oldMeta);
    expect(
      db.prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id").all(),
    ).toEqual(oldMapping);
    expect(
      db
        .prepare(
          "SELECT document_id, corpus_digest, chunk_digest, dense_digest, chunk_count FROM document_digests ORDER BY document_id",
        )
        .all(),
    ).toEqual(oldDigests);
    expect(db.prepare("SELECT * FROM projection_state WHERE id = 1").get()).toEqual(
      oldProjectionState,
    );
    expect(store.counts()).toEqual(oldCounts);
  });

  it("rolls back document, children, FTS, and manifest when a late manifest write fails", () => {
    const doc = makeDoc("doc-late-fail", { title: "Late Fail Original" });
    const oldChunk = makeChunk(doc.id, 0, "late fail original content");
    store.commitDocument(makeInput(doc, [oldChunk]));
    const oldDocument = store.getDocument(doc.id);
    const oldChunks = store.getChunks(doc.id);
    const oldManifest = store.getManifest();
    const oldFts = ftsRows(db);
    const oldMeta = db
      .prepare(
        "SELECT chunk_hash, row_count, updated_at FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
      )
      .get() as { chunk_hash: string; row_count: number; updated_at: string };
    const oldMapping = db
      .prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id")
      .all();
    const oldDigests = db
      .prepare(
        "SELECT document_id, corpus_digest, chunk_digest, dense_digest, chunk_count FROM document_digests ORDER BY document_id",
      )
      .all();
    const oldProjectionState = db.prepare("SELECT * FROM projection_state WHERE id = 1").get();
    const oldCounts = store.counts();

    db.exec(`
      CREATE TRIGGER fail_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'manifest write failed');
      END;
    `);
    const replacement = makeChunk(doc.id, 0, "late fail replacement content");
    expect(() =>
      store.commitDocument(
        makeInput(makeDoc(doc.id, { title: "Late Fail Replacement" }), [replacement]),
      ),
    ).toThrow(StorageError);

    expect(store.getDocument(doc.id)).toEqual(oldDocument);
    expect(store.getChunks(doc.id)).toEqual(oldChunks);
    expect(store.getManifest()).toEqual(oldManifest);
    expect(ftsRows(db)).toEqual(oldFts);
    expect(
      db
        .prepare(
          "SELECT chunk_hash, row_count, updated_at FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
        )
        .get(),
    ).toEqual(oldMeta);
    expect(
      db.prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id").all(),
    ).toEqual(oldMapping);
    expect(
      db
        .prepare(
          "SELECT document_id, corpus_digest, chunk_digest, dense_digest, chunk_count FROM document_digests ORDER BY document_id",
        )
        .all(),
    ).toEqual(oldDigests);
    expect(db.prepare("SELECT * FROM projection_state WHERE id = 1").get()).toEqual(
      oldProjectionState,
    );
    expect(store.counts()).toEqual(oldCounts);
    db.exec("DROP TRIGGER fail_manifest_update");
  });

  it("rejects commits with incompatible embedding/vector/chunking configuration and keeps the old state", () => {
    const doc = makeDoc("doc-incompatible");
    store.commitDocument(makeInput(doc, [makeChunk(doc.id, 0, "compatible baseline")]));
    const oldManifest = store.getManifest();
    const oldChunks = store.getChunks(doc.id);

    const mismatches: Array<Partial<CommitDocumentInput>> = [
      { embedding: { model: "other-model", normalize: true, dimension: 4 } },
      { embedding: { model: "embed-model", normalize: false, dimension: 4 } },
      { embedding: { model: "embed-model", normalize: true, dimension: 8 } },
      { vectorStore: { name: "qdrant", collection: "other_collection" } },
      { vectorStore: { name: "other-vector", collection: "ayaka_chunks" } },
      { chunkingHash: "other-chunking-hash" },
    ];
    for (const override of mismatches) {
      expect(() =>
        store.commitDocument(
          makeInput(makeDoc(doc.id), [makeChunk(doc.id, 0, "rejected change")], override),
        ),
      ).toThrow(IndexNotReadyError);
      expect(store.getManifest()).toEqual(oldManifest);
      expect(store.getChunks(doc.id)).toEqual(oldChunks);
    }
  });

  it("keeps existing embedding configuration when committing a no-chunks document", () => {
    const firstDoc = makeDoc("doc-with-chunks");
    store.commitDocument(makeInput(firstDoc, [makeChunk(firstDoc.id, 0, "vectorized content")]));
    const manifestWithChunks = store.getManifest();
    if (manifestWithChunks === null) throw new Error("expected manifest");

    const tableOnlyDoc = makeDoc("doc-table-only");
    const result = store.commitDocument(makeInput(tableOnlyDoc, []));
    expect(result.manifest.embedding).toEqual(manifestWithChunks.embedding);
    expect(result.manifest.vectorStore).toEqual(manifestWithChunks.vectorStore);
    expect(result.manifest.counts).toEqual({ documents: 2, chunks: 1 });
  });
});
