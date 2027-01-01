import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stableHashWithLength } from "../../../src/domain/ids.js";
import { StorageError } from "../../../src/errors.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { MIGRATIONS, migrateDatabase, SCHEMA_VERSION } from "../../../src/storage/migrations.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import { createMigrationHarness } from "./sqlite-store-helpers.js";

const harness = createMigrationHarness();

let workDir: string;

describe("database migrations", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    workDir = ctx.workDir;
  });

  afterEach(() => harness.cleanup());

  it("migrates a fresh database to SCHEMA_VERSION and is idempotent", () => {
    const dbPath = path.join(workDir, "fresh.sqlite");
    const raw = new Database(dbPath);
    try {
      migrateDatabase(raw);
      expect(raw.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const tables = (
        raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(tables).toContain("documents");
      expect(tables).toContain("chunks_fts_word");
      expect(tables).toContain("ingest_jobs");
      migrateDatabase(raw);
      expect(raw.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    } finally {
      raw.close();
    }
  });

  it("upgrades a legacy v0 database with existing tables idempotently", () => {
    const dbPath = path.join(workDir, "legacy.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw
        .prepare(
          "INSERT INTO documents (id, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "doc-legacy",
          "/tmp/legacy.pdf",
          "hash-legacy",
          "legacy.pdf",
          "Legacy",
          1,
          "2026-12-24T00:00:00Z",
          "{}",
        );
      expect(raw.pragma("user_version", { simple: true })).toBe(0);
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-legacy")?.title).toBe("Legacy");
    } finally {
      opened.close();
    }
  });

  it("upgrades a v1 database to the latest schema while preserving canonical data", () => {
    const dbPath = path.join(workDir, "v1.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw.pragma("user_version = 1");
      raw
        .prepare(
          "INSERT INTO documents (id, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("doc-v1", "/tmp/v1.pdf", "hash-v1", "v1.pdf", "V1", 1, "2026-12-24T00:00:00Z", "{}");
      expect(
        raw
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ingest_jobs'")
          .get(),
      ).toBeUndefined();
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      expect(
        opened
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ingest_jobs'")
          .get(),
      ).toBeDefined();
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-v1")).toMatchObject({
        title: "V1",
        version: 1,
        userMetadata: {},
      });
    } finally {
      opened.close();
    }
  });

  it("upgrades a v2 database to the latest schema with document version defaulting to 1 and empty user metadata, preserving chunks and manifest", () => {
    const dbPath = path.join(workDir, "v2.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw.exec(MIGRATIONS[1]?.sql ?? "");
      raw.pragma("user_version = 2");
      raw
        .prepare(
          "INSERT INTO documents (id, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run("doc-v2", "/tmp/v2.pdf", "hash-v2", "v2.pdf", "V2", 1, "2026-12-24T00:00:00Z", "{}");
      raw
        .prepare(
          `INSERT INTO chunks (
             id, document_id, chunk_index, text, embedding_text, page_start, page_end,
             section_path, block_ids, chunk_type, content_hash, table_id, cell_ids,
             row_index, header_path, unit, metadata_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "c-v2-00000",
          "doc-v2",
          0,
          "v2 chunk",
          "v2 chunk",
          1,
          1,
          "[]",
          "[]",
          "text",
          "chunk-hash",
          null,
          "[]",
          null,
          "[]",
          "",
          "{}",
        );
      raw
        .prepare("INSERT INTO index_manifest (id, manifest_json, updated_at) VALUES (1, ?, ?)")
        .run(
          JSON.stringify({
            manifestVersion: 1,
            indexVersion: "index-v2",
            corpusHash: "corpus",
            chunkHash: "chunk",
            denseTextHash: "dense",
            chunking: { strategy: "section_max", maxChars: 1800, maxEmbeddingChars: 12000 },
            chunkingHash: "chunking",
            embedding: { model: "model", normalize: true, dimension: 4 },
            vectorStore: { name: "qdrant", collection: null },
            lexical: {
              backend: "fts5_word_bm25",
              tokenizer: "porter unicode61",
              k1: 1.2,
              b: 0.75,
            },
            counts: { documents: 1, chunks: 1 },
            builtAt: "2026-12-24T00:00:00Z",
          }),
          "2026-12-24T00:00:00Z",
        );
      expect(
        raw
          .prepare("PRAGMA table_info(documents)")
          .all()
          .some((column) => (column as { name: string }).name === "version"),
      ).toBe(false);
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const columns = opened.prepare("PRAGMA table_info(documents)").all() as Array<{
        name: string;
        notnull: number;
        dflt_value: string | null;
      }>;
      const versionColumn = columns.find((column) => column.name === "version");
      expect(versionColumn).toMatchObject({ notnull: 1 });
      expect(versionColumn?.dflt_value).toBe("1");
      const userMetadataColumn = columns.find((column) => column.name === "user_metadata_json");
      expect(userMetadataColumn).toMatchObject({ notnull: 1 });
      expect(userMetadataColumn?.dflt_value).toBe("'{}'");
      const index = opened
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("idx_documents_source_path");
      expect(index).toBeDefined();
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-v2")).toMatchObject({
        title: "V2",
        version: 1,
        userMetadata: {},
      });
      expect(store.getChunks("doc-v2")).toHaveLength(1);
      const migratedManifest = store.getManifest();
      expect(migratedManifest?.indexVersion).not.toBe("index-v2");
      expect(migratedManifest?.corpusHash).toBe(store.corpusHash());
      expect(migratedManifest?.chunkHash).toBe(store.chunkHash());
      expect(migratedManifest?.denseTextHash).toBe(store.denseTextHash());
      expect(migratedManifest?.indexVersion).toBe(
        stableHashWithLength(
          32,
          "model",
          "qdrant",
          null,
          migratedManifest?.corpusHash,
          migratedManifest?.chunkHash,
          migratedManifest?.denseTextHash,
          "chunking",
          4,
          "fts5_word_bm25",
          "porter unicode61",
        ),
      );
    } finally {
      opened.close();
    }
  });

  it("upgrades a v3 database to the latest schema with default empty user metadata and preserves existing data", () => {
    const dbPath = path.join(workDir, "v3.sqlite");
    const raw = new Database(dbPath);
    try {
      raw.exec(MIGRATIONS[0]?.sql ?? "");
      raw.exec(MIGRATIONS[1]?.sql ?? "");
      raw.exec(MIGRATIONS[2]?.sql ?? "");
      raw.pragma("user_version = 3");
      raw
        .prepare(
          "INSERT INTO documents (id, version, source_path, source_hash, filename, title, page_count, created_at, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          "doc-v3",
          2,
          "/tmp/v3.pdf",
          "hash-v3",
          "v3.pdf",
          "V3",
          1,
          "2026-12-24T00:00:00Z",
          '{"source":"v3"}',
        );
      expect(
        raw
          .prepare("PRAGMA table_info(documents)")
          .all()
          .some((column) => (column as { name: string }).name === "user_metadata_json"),
      ).toBe(false);
    } finally {
      raw.close();
    }
    const opened = openDatabase(dbPath);
    try {
      expect(opened.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
      const store = new EvidenceStore(opened);
      expect(store.getDocument("doc-v3")).toMatchObject({
        id: "doc-v3",
        sourcePath: "/tmp/v3.pdf",
        version: 2,
        title: "V3",
        metadata: { source: "v3" },
        userMetadata: {},
      });
    } finally {
      opened.close();
    }
  });

  it("fails fast when the database schema version is newer than supported", () => {
    const dbPath = path.join(workDir, "future.sqlite");
    const raw = new Database(dbPath);
    raw.pragma("user_version = 6");
    raw.close();
    try {
      openDatabase(dbPath);
      throw new Error("expected StorageError");
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect((error as StorageError).code).toBe("schema_mismatch");
      expect((error as StorageError).message).toContain("6");
    }
    const verify = new Database(dbPath);
    try {
      expect(verify.pragma("user_version", { simple: true })).toBe(6);
      expect(
        verify
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'documents'")
          .get(),
      ).toBeUndefined();
    } finally {
      verify.close();
    }
  });

  it("rolls back failed migrations and rejects invalid migration lists", () => {
    const db = new Database(":memory:");
    try {
      try {
        migrateDatabase(db, [
          { version: 1, sql: "CREATE TABLE ok (id INTEGER)" },
          { version: 2, sql: "CREATE TABLE broken (" },
        ]);
        throw new Error("expected StorageError");
      } catch (error) {
        expect(error).toBeInstanceOf(StorageError);
        expect((error as StorageError).code).toBe("sqlite_error");
      }
      expect(db.pragma("user_version", { simple: true })).toBe(0);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ok'").get(),
      ).toBeUndefined();

      for (const migrations of [
        [],
        [{ version: 2, sql: "CREATE TABLE x (id INTEGER)" }],
        [
          { version: 1, sql: "CREATE TABLE x (id INTEGER)" },
          { version: 3, sql: "CREATE TABLE y (id INTEGER)" },
        ],
      ]) {
        try {
          migrateDatabase(db, migrations);
          throw new Error("expected StorageError");
        } catch (error) {
          expect(error).toBeInstanceOf(StorageError);
          expect((error as StorageError).code).toBe("schema_mismatch");
        }
      }
    } finally {
      db.close();
    }
  });
});
