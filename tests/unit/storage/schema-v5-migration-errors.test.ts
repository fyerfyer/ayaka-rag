import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StorageError } from "../../../src/errors.js";
import { LexicalIndex } from "../../../src/indexing/lexical.js";
import { EvidenceStore } from "../../../src/storage/evidence/index.js";
import { openDatabase } from "../../../src/storage/sqlite.js";
import { createSchemaV5Harness, createV4DatabaseWithData } from "./schema-v5-migration-helpers.js";

const harness = createSchemaV5Harness();

let workDir: string;

describe("schema v5 migration", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    workDir = ctx.workDir;
  });

  afterEach(() => harness.cleanup());

  it("rolls back schema and data changes when a v5 migration step fails", () => {
    const dbPath = path.join(workDir, "v4-failure.sqlite");
    const { oldManifestJson } = createV4DatabaseWithData(dbPath);
    const raw = new Database(dbPath);
    const oldFtsRows = raw
      .prepare(
        "SELECT chunk_id, document_id, text, section_path, doc_title FROM chunks_fts_word ORDER BY rowid",
      )
      .all();
    const oldMeta = raw
      .prepare("SELECT * FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'")
      .get();
    raw.exec(`
      CREATE TRIGGER fail_v5_manifest_update
      BEFORE UPDATE ON index_manifest
      BEGIN
        SELECT RAISE(ABORT, 'injected v5 migration failure');
      END;
    `);
    raw.close();

    expect(() => openDatabase(dbPath)).toThrow(StorageError);
    try {
      openDatabase(dbPath);
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect((error as StorageError).code).toBe("sqlite_error");
      expect(String((error as StorageError).cause)).toContain("injected v5 migration failure");
    }

    const verify = new Database(dbPath);
    try {
      expect(verify.pragma("user_version", { simple: true })).toBe(4);
      expect(
        verify
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('document_digests','projection_state','lexical_projection_rowids')",
          )
          .all(),
      ).toEqual([]);
      const metaColumns = verify
        .prepare("PRAGMA table_info(lexical_projection_meta)")
        .all() as Array<{
        name: string;
      }>;
      expect(metaColumns.map((column) => column.name)).not.toContain("row_count");
      const indexNames = (
        verify
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexNames).toContain("idx_chunks_document_chunk_index");
      expect(indexNames).not.toContain("idx_chunks_table_row");
      expect(indexNames).not.toContain("idx_tables_document");
      expect(indexNames).not.toContain("idx_table_cells_document");
      expect(
        verify
          .prepare(
            "SELECT chunk_id, document_id, text, section_path, doc_title FROM chunks_fts_word ORDER BY rowid",
          )
          .all(),
      ).toEqual(oldFtsRows);
      expect(
        verify
          .prepare("SELECT * FROM lexical_projection_meta WHERE table_name = 'chunks_fts_word'")
          .get(),
      ).toEqual(oldMeta);
      expect(
        (
          verify.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as {
            manifest_json: string;
          }
        ).manifest_json,
      ).toBe(oldManifestJson);
      expect(
        (verify.prepare("SELECT COUNT(*) AS count FROM chunks").get() as { count: number }).count,
      ).toBe(2);
      verify.exec("DROP TRIGGER fail_v5_manifest_update");
    } finally {
      verify.close();
    }

    const migrated = openDatabase(dbPath);
    try {
      expect(migrated.pragma("user_version", { simple: true })).toBe(5);
      const store = new EvidenceStore(migrated);
      expect(store.getManifest()?.corpusHash).toBe(store.corpusHash());
      expect(new LexicalIndex(migrated).projectionIssue()).toBeNull();
    } finally {
      migrated.close();
    }
  });

  it("reports schema_mismatch instead of migrating databases newer than v5", () => {
    const dbPath = path.join(workDir, "future-v6.sqlite");
    const raw = new Database(dbPath);
    raw.pragma("user_version = 6");
    raw.close();
    try {
      openDatabase(dbPath);
      throw new Error("expected schema mismatch");
    } catch (error) {
      expect(error).toBeInstanceOf(StorageError);
      expect((error as StorageError).code).toBe("schema_mismatch");
    }
  });

  it("keeps old manifest validation failures explicit while leaving v4 data untouched", () => {
    const dbPath = path.join(workDir, "v4-bad-manifest.sqlite");
    createV4DatabaseWithData(dbPath);
    const raw = new Database(dbPath);
    raw.prepare("UPDATE index_manifest SET manifest_json = ? WHERE id = 1").run("{broken-manifest");
    raw.close();
    expect(() => openDatabase(dbPath)).toThrow(StorageError);
    const verify = new Database(dbPath);
    try {
      expect(verify.pragma("user_version", { simple: true })).toBe(4);
    } finally {
      verify.close();
    }
  });
});
