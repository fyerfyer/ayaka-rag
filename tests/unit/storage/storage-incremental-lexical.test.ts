import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../../src/domain/ids.js";
import { StorageError } from "../../../src/errors.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import { emptyDigestState, finalizeChunkHash } from "../../../src/storage/digests.js";
import { rebuildLexicalProjectionRows } from "../../../src/storage/lexical-projection.js";
import {
  commitDoc,
  createStorageIncrementalHarness,
  expectManifestMatchesCanonical,
  ftsSnapshot,
  makeChunk,
  makeDoc,
  makeInput,
  snapshotState,
} from "./storage-incremental-helpers.js";

const harness = createStorageIncrementalHarness();
const { openStore } = harness;

describe("incremental storage maintenance", () => {
  beforeEach(() => {
    harness.setup();
  });

  afterEach(() => harness.cleanup());

  it("maintains lexical rows incrementally without rebuilding unaffected documents", () => {
    const { db, store } = openStore();
    try {
      const docA = makeDoc("doc-aaa");
      const aChunks = [
        makeChunk(docA.id, 0, "alpha oldterm one"),
        makeChunk(docA.id, 1, "alpha oldterm two"),
      ];
      commitDoc(store, docA, aChunks);
      const snapshotA = ftsSnapshot(db);
      const mappingA = db
        .prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id")
        .all() as Array<{ chunk_id: string; rowid: number }>;
      expect(mappingA).toHaveLength(2);
      const maxRowidA = Math.max(...mappingA.map((row) => row.rowid));

      const docB = makeDoc("doc-bbb");
      const bChunks = [makeChunk(docB.id, 0, "beta newterm")];
      commitDoc(store, docB, bChunks);

      const snapshotAfterB = ftsSnapshot(db);
      for (const row of snapshotA) {
        const current = snapshotAfterB.find((candidate) => candidate.chunk_id === row.chunk_id);
        expect(current).toEqual(row);
      }
      const mappingAfterB = db
        .prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id")
        .all() as Array<{ chunk_id: string; rowid: number }>;
      for (const row of mappingA) {
        expect(mappingAfterB).toContainEqual(row);
      }
      const bRowid = mappingAfterB.find((row) => row.chunk_id === bChunks[0]?.id)?.rowid;
      expect(bRowid).toBeGreaterThan(maxRowidA);
      expect(bRowid).toBe(maxRowidA + 1);
      const metaAfterB = db
        .prepare(
          "SELECT chunk_hash, row_count FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
        )
        .get() as { chunk_hash: string; row_count: number };
      expect(metaAfterB.row_count).toBe(3);
      expect(metaAfterB.chunk_hash).toBe(store.chunkHash());

      const replacement = [makeChunk(docA.id, 0, "alpha freshterm")];
      const replaceResult = store.commitDocument(
        makeInput(makeDoc(docA.id, { title: "Replaced Title" }), replacement),
      );
      expect(replaceResult.replaced).toBe(true);
      expect(replaceResult.oldChunks.map((ref) => ref.chunkId).sort()).toEqual(
        aChunks.map((chunk) => chunk.id).sort(),
      );
      const snapshotAfterReplace = ftsSnapshot(db);
      expect(snapshotAfterReplace.map((row) => row.chunk_id).sort()).toEqual(
        [replacement[0]?.id, bChunks[0]?.id].sort(),
      );
      expect(snapshotAfterReplace.find((row) => row.chunk_id === bChunks[0]?.id)).toEqual(
        snapshotAfterB.find((row) => row.chunk_id === bChunks[0]?.id),
      );
      const mappingAfterReplace = db
        .prepare("SELECT chunk_id, rowid FROM lexical_projection_rowids ORDER BY chunk_id")
        .all() as Array<{ chunk_id: string; rowid: number }>;
      expect(mappingAfterReplace.find((row) => row.chunk_id === bChunks[0]?.id)?.rowid).toBe(
        bRowid,
      );
      expect(mappingAfterReplace.find((row) => row.chunk_id === aChunks[0]?.id)?.rowid).not.toBe(
        mappingA.find((row) => row.chunk_id === aChunks[0]?.id)?.rowid,
      );
      expect(mappingAfterReplace.find((row) => row.chunk_id === aChunks[1]?.id)).toBeUndefined();
      const metaAfterReplace = db
        .prepare(
          "SELECT chunk_hash, row_count FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
        )
        .get() as { chunk_hash: string; row_count: number };
      expect(metaAfterReplace).toEqual({
        chunk_hash: store.chunkHash(),
        row_count: 2,
      });

      const lexical = new LexicalIndex(db);
      expect(lexical.projectionIssue()).toBeNull();
      expect(lexical.search("oldterm", 10)).toEqual([]);
      expect(lexical.search("freshterm", 10).map((hit) => hit.chunkId)).toEqual([
        replacement[0]?.id,
      ]);
      expect(lexical.search("newterm", 10).map((hit) => hit.chunkId)).toEqual([bChunks[0]?.id]);

      const beforeRebuildSnapshot = ftsSnapshot(db);
      const queries = ["alpha", "freshterm", "newterm", "beta"];
      const beforeSearch = queries.map((query) => lexical.search(query, 10));
      expect(rebuildLexicalProjectionRows(db)).toBe(2);
      expect(ftsSnapshot(db).map((row) => ({ ...row, rowid: 0 }))).toEqual(
        beforeRebuildSnapshot.map((row) => ({ ...row, rowid: 0 })),
      );
      const afterSearch = queries.map((query) => lexical.search(query, 10));
      expect(afterSearch.map((hits) => hits.map((hit) => hit.chunkId))).toEqual(
        beforeSearch.map((hits) => hits.map((hit) => hit.chunkId)),
      );
      for (let queryIndex = 0; queryIndex < beforeSearch.length; queryIndex += 1) {
        const beforeHits = beforeSearch[queryIndex] ?? [];
        const afterHits = afterSearch[queryIndex] ?? [];
        expect(afterHits).toHaveLength(beforeHits.length);
        for (let hitIndex = 0; hitIndex < beforeHits.length; hitIndex += 1) {
          expect(afterHits[hitIndex]?.score).toBeCloseTo(beforeHits[hitIndex]?.score ?? 0, 10);
        }
      }
      expect(lexical.projectionIssue()).toBeNull();

      const deleteResult = store.deleteDocuments([docB.id, "missing-doc"]);
      expect(deleteResult.deleted.map((document) => document.id)).toEqual([docB.id]);
      expect(ftsSnapshot(db).map((row) => row.chunk_id)).toEqual([replacement[0]?.id]);
      expect(
        db
          .prepare("SELECT COUNT(*) AS count FROM lexical_projection_rowids WHERE chunk_id = ?")
          .get(bChunks[0]?.id) as { count: number },
      ).toEqual({ count: 0 });
      expect(lexical.projectionIssue()).toBeNull();
      expect(lexical.search("newterm", 10)).toEqual([]);
      expect(lexical.search("freshterm", 10).map((hit) => hit.chunkId)).toEqual([
        replacement[0]?.id,
      ]);
      expectManifestMatchesCanonical(db, store);

      const last = store.deleteDocuments([docA.id]);
      expect(last.deleted.map((document) => document.id)).toEqual([docA.id]);
      expect(store.getManifest()).toBeNull();
      expect(ftsSnapshot(db)).toEqual([]);
      expect(
        (
          db.prepare("SELECT COUNT(*) AS count FROM lexical_projection_rowids").get() as {
            count: number;
          }
        ).count,
      ).toBe(0);
      expect(
        db
          .prepare(
            "SELECT chunk_hash, row_count FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'",
          )
          .get(),
      ).toEqual({ chunk_hash: finalizeChunkHash(emptyDigestState()), row_count: 0 });
      const state = db
        .prepare(
          "SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count FROM projection_state WHERE id = 1",
        )
        .get();
      expect(state).toEqual({
        corpus_sum: "0".repeat(64),
        chunk_sum: "0".repeat(64),
        dense_sum: "0".repeat(64),
        document_count: 0,
        chunk_count: 0,
      });
      expect(
        (db.prepare("SELECT COUNT(*) AS count FROM document_digests").get() as { count: number })
          .count,
      ).toBe(0);
      expect(lexical.projectionIssue()).toBeNull();
    } finally {
      db.close();
    }
  });

  it("subtracts digests and removes lexical rows for all documents in a legacy multi-document replacement", () => {
    const { db, store } = openStore("legacy-replace.sqlite");
    try {
      const sharedPath = "/tmp/legacy-shared.pdf";
      const oldA = makeDoc("doc-legacy-a", {
        sourcePath: sharedPath,
        sourceHash: sha256Hex("legacy-a"),
      });
      const oldB = makeDoc("doc-legacy-b", {
        sourcePath: sharedPath,
        sourceHash: sha256Hex("legacy-b"),
      });
      const oldAChunks = [makeChunk(oldA.id, 0, "legacy alpha")];
      const oldBChunks = [
        makeChunk(oldB.id, 0, "legacy beta"),
        makeChunk(oldB.id, 1, "legacy gamma"),
      ];
      commitDoc(store, oldA, oldAChunks);
      commitDoc(store, oldB, oldBChunks);
      expectManifestMatchesCanonical(db, store);

      const replacement = makeDoc("doc-legacy-new", {
        version: 2,
        sourcePath: sharedPath,
        sourceHash: sha256Hex("legacy-new"),
      });
      const replacementChunks = [makeChunk(replacement.id, 0, "legacy fresh")];
      const result = store.commitDocument({
        ...makeInput(replacement, replacementChunks),
        replaceDocumentIds: [oldA.id, oldB.id],
      });
      expect(result.replaced).toBe(true);
      expect(result.replacedDocumentIds).toEqual([oldA.id, oldB.id]);
      expect(result.replacedOldChunks).toEqual([
        ...oldAChunks.map((chunk) => ({
          documentId: oldA.id,
          chunkId: chunk.id,
          vectorHash: sha256Hex(chunk.embeddingText),
        })),
        ...oldBChunks.map((chunk) => ({
          documentId: oldB.id,
          chunkId: chunk.id,
          vectorHash: sha256Hex(chunk.embeddingText),
        })),
      ]);
      expectManifestMatchesCanonical(db, store);
      expect(
        db.prepare("SELECT document_id FROM document_digests ORDER BY document_id").all(),
      ).toEqual([{ document_id: replacement.id }]);
      expect(ftsSnapshot(db).map((row) => row.document_id)).toEqual([replacement.id]);
      expect(
        (
          db.prepare("SELECT COUNT(*) AS count FROM lexical_projection_rowids").get() as {
            count: number;
          }
        ).count,
      ).toBe(1);
      const lexical = new LexicalIndex(db);
      expect(lexical.projectionIssue()).toBeNull();
      expect(lexical.search("legacy", 10).map((hit) => hit.chunkId)).toEqual([
        replacementChunks[0]?.id,
      ]);
      expect(lexical.search("gamma", 10)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rolls back lexical rows, mapping, meta, digests, projection state, and manifest on failure", () => {
    const { db, store } = openStore("rollback.sqlite");
    try {
      const docA = makeDoc("doc-rba");
      const docB = makeDoc("doc-rbb");
      const chunksA = [
        makeChunk(docA.id, 0, "original alpha"),
        makeChunk(docA.id, 1, "original beta"),
      ];
      const chunksB = [makeChunk(docB.id, 0, "other gamma")];
      commitDoc(store, docA, chunksA);
      commitDoc(store, docB, chunksB);
      const before = snapshotState(db);
      const lexical = new LexicalIndex(db);
      const beforeSearch = lexical.search("original", 10);
      expect(beforeSearch.length).toBe(2);

      db.exec(`
        CREATE TRIGGER fail_manifest_write
        BEFORE UPDATE ON index_manifest
        BEGIN
          SELECT RAISE(ABORT, 'manifest failure');
        END;
      `);

      expect(() =>
        store.commitDocument(
          makeInput(makeDoc(docA.id, { title: "Changed" }), [
            makeChunk(docA.id, 0, "replacement delta"),
          ]),
        ),
      ).toThrow(StorageError);
      expect(snapshotState(db)).toEqual(before);
      expect(lexical.search("original", 10)).toHaveLength(2);
      expect(lexical.search("replacement", 10)).toEqual([]);

      expect(() => store.deleteDocuments([docB.id])).toThrow(StorageError);
      expect(snapshotState(db)).toEqual(before);
      expect(lexical.search("other", 10)).toHaveLength(1);
      expect(lexical.projectionIssue()).toBeNull();

      db.exec("DROP TRIGGER fail_manifest_write");
      commitDoc(store, docA, [makeChunk(docA.id, 0, "replacement delta")]);
      expect(lexical.search("original", 10)).toEqual([]);
      expect(lexical.search("replacement", 10).map((hit) => hit.chunkId)).toEqual([chunksA[0]?.id]);
      expectManifestMatchesCanonical(db, store);
    } finally {
      db.close();
    }
  });

  it("detects lexical mapping and row_count drift and repairs it with a full rebuild", () => {
    const { db, store } = openStore("projection-drift.sqlite");
    try {
      const doc = makeDoc("doc-drift");
      const chunks = [makeChunk(doc.id, 0, "drift alpha"), makeChunk(doc.id, 1, "drift beta")];
      commitDoc(store, doc, chunks);
      const lexical = new LexicalIndex(db);
      expect(lexical.projectionIssue()).toBeNull();

      db.prepare(
        "UPDATE lexical_projection_meta SET row_count = 99 WHERE table_name = 'chunks_fts_word'",
      ).run();
      expect(lexical.projectionIssue()).not.toBeNull();
      expect(lexical.ensureProjection()).toBe(2);
      expect(lexical.projectionIssue()).toBeNull();

      db.prepare("DELETE FROM lexical_projection_rowids WHERE chunk_id = ?").run(
        chunks[0]?.id ?? "",
      );
      expect(lexical.projectionIssue()).not.toBeNull();
      expect(lexical.rebuild()).toBe(2);
      expect(lexical.projectionIssue()).toBeNull();
      expect(
        (
          db.prepare("SELECT COUNT(*) AS count FROM lexical_projection_rowids").get() as {
            count: number;
          }
        ).count,
      ).toBe(2);
    } finally {
      db.close();
    }
  });
});
