import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex, stableHashWithLength } from "../../../src/domain/ids.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import { repairVectorIndex } from "../../../src/ingestion/repair.js";
import { inspectKbStatus } from "../../../src/retrieval/status.js";
import { computeCanonicalDigestState } from "../../../src/storage/digest-state.js";
import {
  emptyDigestState,
  finalizeChunkHash,
  finalizeCorpusHash,
  finalizeDenseTextHash,
} from "../../../src/storage/digests.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { SCHEMA_VERSION } from "../../../src/storage/migrations.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import {
  createSchemaV5Harness,
  createV4DatabaseWithData,
  expectedStateAndContributions,
  fakeVectorStore,
  insertV4Document,
  manifestJson,
  v4SchemaSql,
  ZERO_SUM,
} from "./schema-v5-migration-helpers.js";

const harness = createSchemaV5Harness();

let workDir: string;

describe("schema v5 migration", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    workDir = ctx.workDir;
  });

  afterEach(() => harness.cleanup());

  it("migrates a populated v4 database in one transaction and backfills FTS, digests, and manifest", async () => {
    const dbPath = path.join(workDir, "v4-populated.sqlite");
    const { documents, chunksByDocument } = createV4DatabaseWithData(dbPath);
    const expectedState = expectedStateAndContributions(documents, chunksByDocument);
    const expectedCorpusHash = finalizeCorpusHash(expectedState);
    const expectedChunkHash = finalizeChunkHash(expectedState);
    const expectedDenseTextHash = finalizeDenseTextHash(expectedState);
    const expectedIndexVersion = stableHashWithLength(
      32,
      "embed-model",
      "fake-vector",
      "fake_chunks",
      expectedCorpusHash,
      expectedChunkHash,
      expectedDenseTextHash,
      "chunking-hash-v4",
      4,
      "fts5_word_bm25",
      "porter unicode61",
    );

    const db = openDatabase(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe(5);
      const tableNames = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(tableNames).toEqual(
        expect.arrayContaining([
          "lexical_projection_rowids",
          "document_digests",
          "projection_state",
        ]),
      );
      const metaColumns = db.prepare("PRAGMA table_info(lexical_projection_meta)").all() as Array<{
        name: string;
      }>;
      expect(metaColumns.map((column) => column.name)).toContain("row_count");

      const projectionState = db
        .prepare(
          `SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count
           FROM projection_state WHERE id = 1`,
        )
        .get() as {
        corpus_sum: string;
        chunk_sum: string;
        dense_sum: string;
        document_count: number;
        chunk_count: number;
      };
      expect(projectionState).toEqual({
        corpus_sum: expectedState.corpusSum,
        chunk_sum: expectedState.chunkSum,
        dense_sum: expectedState.denseSum,
        document_count: 2,
        chunk_count: 2,
      });
      const canonicalState = computeCanonicalDigestState(db);
      expect(canonicalState).toEqual(expectedState);

      const digestRows = db
        .prepare("SELECT document_id, chunk_count FROM document_digests ORDER BY document_id")
        .all() as Array<{ document_id: string; chunk_count: number }>;
      expect(digestRows).toEqual([
        { document_id: "doc-v4-1", chunk_count: 2 },
        { document_id: "doc-v4-2", chunk_count: 0 },
      ]);

      const mappingRows = db
        .prepare(
          `SELECT r.chunk_id AS chunk_id, r.rowid AS rowid, f.chunk_id AS fts_chunk_id
           FROM lexical_projection_rowids AS r
           JOIN chunks_fts_word AS f ON f.rowid = r.rowid
           ORDER BY r.chunk_id`,
        )
        .all() as Array<{ chunk_id: string; rowid: number; fts_chunk_id: string }>;
      expect(mappingRows).toEqual([
        { chunk_id: "c-v4-1-0", rowid: mappingRows[0]?.rowid, fts_chunk_id: "c-v4-1-0" },
        { chunk_id: "c-v4-1-1", rowid: mappingRows[1]?.rowid, fts_chunk_id: "c-v4-1-1" },
      ]);
      expect(mappingRows.every((row) => Number.isInteger(row.rowid))).toBe(true);
      const meta = db
        .prepare(
          `SELECT chunk_hash, row_count FROM lexical_projection_meta
           WHERE table_name = 'chunks_fts_word'`,
        )
        .get() as { chunk_hash: string; row_count: number };
      expect(meta).toEqual({ chunk_hash: expectedChunkHash, row_count: 2 });
      const ftsCount = (
        db.prepare("SELECT COUNT(*) AS count FROM chunks_fts_word").get() as { count: number }
      ).count;
      expect(ftsCount).toBe(2);
      const staleFts = db
        .prepare("SELECT COUNT(*) AS count FROM chunks_fts_word WHERE chunk_id = 'old-chunk'")
        .get() as { count: number };
      expect(staleFts.count).toBe(0);

      const store = new EvidenceStore(db);
      expect(store.getDocument("doc-v4-1")).toMatchObject({
        title: "Migration Doc One",
        version: 1,
      });
      expect(store.getChunks("doc-v4-1").map((chunk) => chunk.id)).toEqual([
        "c-v4-1-0",
        "c-v4-1-1",
      ]);
      expect(store.getTableCells("t-v4-1")).toHaveLength(1);
      expect(store.corpusHash()).toBe(expectedCorpusHash);
      expect(store.chunkHash()).toBe(expectedChunkHash);
      expect(store.denseTextHash()).toBe(expectedDenseTextHash);
      const manifest = store.getManifest();
      expect(manifest).not.toBeNull();
      expect(manifest).toMatchObject({
        corpusHash: expectedCorpusHash,
        chunkHash: expectedChunkHash,
        denseTextHash: expectedDenseTextHash,
        indexVersion: expectedIndexVersion,
        builtAt: "2026-12-24T00:00:00Z",
        counts: { documents: 2, chunks: 2 },
      });

      const chunks = store.getChunks();
      const refs = chunks.map((chunk) => ({
        documentId: chunk.documentId,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      }));
      const vectorStore = fakeVectorStore(refs);
      const lexical = new LexicalIndex(db);
      expect(lexical.projectionIssue()).toBeNull();
      expect(lexical.search("zebra", 10).map((hit) => hit.chunkId)).toEqual(["c-v4-1-0"]);
      expect(lexical.search("stale", 10)).toEqual([]);

      const status = await inspectKbStatus({
        store,
        lexical,
        vectorStore,
        chunkingHash: "chunking-hash-v4",
        embedding: {
          model: "embed-model",
          normalize: true,
          maxInputChars: 12000,
          queryPrefix: "",
          documentPrefix: "",
        },
        dataDir: workDir,
        language: "en",
      });
      expect(status.state).toBe("ready");
      expect(status.issues).toEqual([]);

      const repair = await repairVectorIndex({
        dataDir: workDir,
        store,
        vectorStore,
        embedder: {
          embedDocuments: async () => {
            throw new Error("repair must not re-embed during migration verification");
          },
        },
        embeddingModel: "embed-model",
        embeddingNormalize: true,
        embeddingMaxInputChars: 12000,
        embeddingQueryPrefix: "",
        embeddingDocumentPrefix: "",
        embedBatchSize: 8,
        upsertBatchSize: 8,
        chunkingHash: "chunking-hash-v4",
        lexical,
      });
      expect(repair).toEqual({
        expectedPoints: 2,
        existingPoints: 2,
        orphanPointsDeleted: 0,
        missingPointsReembedded: 0,
      });

      db.close();
      const reopened = openDatabase(dbPath);
      try {
        expect(reopened.pragma("user_version", { simple: true })).toBe(5);
        expect(new EvidenceStore(reopened).getManifest()).toMatchObject({
          corpusHash: expectedCorpusHash,
          indexVersion: expectedIndexVersion,
          builtAt: "2026-12-24T00:00:00Z",
        });
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
    }
  });

  it("initializes an empty database to schema v5 with zero projection state and no manifest", () => {
    const db = openDatabase(path.join(workDir, "fresh.sqlite"));
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(5);
      const state = db
        .prepare(
          `SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count
           FROM projection_state WHERE id = 1`,
        )
        .get() as {
        corpus_sum: string;
        chunk_sum: string;
        dense_sum: string;
        document_count: number;
        chunk_count: number;
      };
      expect(state).toEqual({
        corpus_sum: ZERO_SUM,
        chunk_sum: ZERO_SUM,
        dense_sum: ZERO_SUM,
        document_count: 0,
        chunk_count: 0,
      });
      expect(
        (db.prepare("SELECT COUNT(*) AS count FROM document_digests").get() as { count: number })
          .count,
      ).toBe(0);
      expect(
        (
          db.prepare("SELECT COUNT(*) AS count FROM lexical_projection_rowids").get() as {
            count: number;
          }
        ).count,
      ).toBe(0);
      const store = new EvidenceStore(db);
      expect(store.getManifest()).toBeNull();
      expect(store.corpusHash()).toBe(finalizeCorpusHash(emptyDigestState()));
    } finally {
      db.close();
    }
  });

  it("migrates a v4 database containing only zero-chunk documents", () => {
    const dbPath = path.join(workDir, "v4-zero-chunks.sqlite");
    const sourceHash = sha256Hex("zero-chunk-source");
    const raw = new Database(dbPath);
    try {
      raw.exec(v4SchemaSql());
      raw.pragma("user_version = 4");
      insertV4Document(raw, { id: "doc-zero", sourceHash, title: "Zero Chunks" });
      raw
        .prepare("INSERT INTO index_manifest (id, manifest_json, updated_at) VALUES (1, ?, ?)")
        .run(manifestJson({ documents: 1, chunks: 0 }), "2026-12-24T00:00:00Z");
    } finally {
      raw.close();
    }
    const expectedState = expectedStateAndContributions(
      [{ id: "doc-zero", sourceHash }],
      new Map(),
    );
    const db = openDatabase(dbPath);
    try {
      expect(db.pragma("user_version", { simple: true })).toBe(5);
      const state = db
        .prepare(
          `SELECT corpus_sum, chunk_sum, dense_sum, document_count, chunk_count
           FROM projection_state WHERE id = 1`,
        )
        .get() as {
        corpus_sum: string;
        chunk_sum: string;
        dense_sum: string;
        document_count: number;
        chunk_count: number;
      };
      expect(state).toEqual({
        corpus_sum: expectedState.corpusSum,
        chunk_sum: ZERO_SUM,
        dense_sum: ZERO_SUM,
        document_count: 1,
        chunk_count: 0,
      });
      const digest = db
        .prepare("SELECT chunk_count FROM document_digests WHERE document_id = 'doc-zero'")
        .get() as { chunk_count: number };
      expect(digest.chunk_count).toBe(0);
      const meta = db
        .prepare(
          `SELECT chunk_hash, row_count FROM lexical_projection_meta
           WHERE table_name = 'chunks_fts_word'`,
        )
        .get() as { chunk_hash: string; row_count: number };
      expect(meta).toEqual({ chunk_hash: finalizeChunkHash(expectedState), row_count: 0 });
      const store = new EvidenceStore(db);
      const manifest = store.getManifest();
      expect(manifest).toMatchObject({
        corpusHash: finalizeCorpusHash(expectedState),
        chunkHash: finalizeChunkHash(expectedState),
        denseTextHash: finalizeDenseTextHash(expectedState),
        counts: { documents: 1, chunks: 0 },
      });
      expect(store.corpusHash()).toBe(manifest?.corpusHash);
      expect(new LexicalIndex(db).projectionIssue()).toBeNull();
    } finally {
      db.close();
    }
  });
});
