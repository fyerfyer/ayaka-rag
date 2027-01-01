import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Rag } from "../../src/client.js";
import { closeDatabase, openDatabase } from "../../src/storage/sqlite.js";
import { prepareCached } from "../../src/storage/statement-cache.js";
import { FakeParser } from "../fakes/fake-parser.js";
import { FakeVectorStore } from "../fakes/fake-vector-store.js";

function planDetails(db: ReturnType<typeof openDatabase>, sql: string, params: unknown[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join("\n");
}

describe("sqlite runtime tuning", () => {
  let workDir: string;
  let dbPath: string;

  beforeEach(() => {
    workDir = mkdtempSync(path.join(tmpdir(), "ayaka-rag-tuning-"));
    dbPath = path.join(workDir, "kb.sqlite");
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("applies WAL tuning pragmas and schema v5 indexes on open", () => {
    const db = openDatabase(dbPath);
    try {
      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.pragma("busy_timeout", { simple: true })).toBe(30000);
      expect(db.pragma("synchronous", { simple: true })).toBe(1);
      expect(db.pragma("cache_size", { simple: true })).toBe(-16000);
      expect(db.pragma("temp_store", { simple: true })).toBe(2);
      expect(db.pragma("journal_size_limit", { simple: true })).toBe(67108864);
      expect(db.pragma("user_version", { simple: true })).toBe(5);

      const indexRows = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
        .all() as Array<{ name: string; sql: string }>;
      const byName = new Map(indexRows.map((row) => [row.name, row.sql]));
      expect(byName.has("idx_chunks_document_chunk_index")).toBe(false);
      expect(byName.get("idx_chunks_table_row")).toContain("chunk_type = 'table_row'");
      expect(byName.get("idx_tables_document")).toContain("tables(document_id)");
      expect(byName.get("idx_table_cells_document")).toContain("table_cells(document_id)");
      expect(byName.get("idx_documents_source_path")).toContain("documents(source_path)");

      expect(db.pragma("optimize")).toEqual([]);
    } finally {
      closeDatabase(db);
    }
    expect(existsSync(dbPath)).toBe(true);
  });

  it("uses the expected indexes for table-row neighbors and delete target queries", () => {
    const db = openDatabase(dbPath);
    try {
      const singleTableRow = planDetails(
        db,
        `SELECT * FROM chunks
         WHERE chunk_type = 'table_row'
           AND table_id = ?
           AND row_index IS NOT NULL
           AND row_index BETWEEN ? AND ?
           AND row_index != ?
         ORDER BY ABS(row_index - ?) ASC, row_index ASC, id ASC`,
        ["t-1", 0, 2, 1, 1],
      );
      expect(singleTableRow).toContain("idx_chunks_table_row");

      const batchTableRow = planDetails(
        db,
        `SELECT r.key AS request_index, c.*
         FROM json_each(?) AS r
         JOIN chunks AS c
           ON c.table_id = json_extract(r.value, '$.tableId')
          AND c.chunk_type = 'table_row'
          AND c.row_index IS NOT NULL
          AND c.row_index BETWEEN json_extract(r.value, '$.rowIndex') - json_extract(r.value, '$.window')
                              AND json_extract(r.value, '$.rowIndex') + json_extract(r.value, '$.window')
          AND c.row_index != json_extract(r.value, '$.rowIndex')
         ORDER BY r.key ASC`,
        ["[]"],
      );
      expect(batchTableRow).toContain("idx_chunks_table_row");

      const documentsByPath = planDetails(
        db,
        `SELECT d.*
         FROM json_each(?) AS r
         JOIN documents AS d ON d.source_path = r.value
         ORDER BY r.key ASC, d.version DESC, d.created_at DESC, d.id DESC`,
        ["[]"],
      );
      expect(documentsByPath).toContain("idx_documents_source_path");

      const tablesByDocument = planDetails(db, "SELECT * FROM tables WHERE document_id = ?", [
        "doc-1",
      ]);
      expect(tablesByDocument).toContain("idx_tables_document");

      const cellsByDocument = planDetails(db, "SELECT * FROM table_cells WHERE document_id = ?", [
        "doc-1",
      ]);
      expect(cellsByDocument).toContain("idx_table_cells_document");

      const chunkRefsByDocument = planDetails(
        db,
        `SELECT c.document_id, c.id, c.embedding_text
         FROM json_each(?) AS r
         JOIN chunks AS c ON c.document_id = r.value
         ORDER BY r.key ASC, c.chunk_index ASC`,
        ["[]"],
      );
      expect(chunkRefsByDocument).toContain("chunks");
      expect(chunkRefsByDocument).toMatch(/document_id=/);

      const chunksByDocument = planDetails(
        db,
        "SELECT * FROM chunks WHERE document_id = ? ORDER BY chunk_index",
        ["doc-1"],
      );
      expect(chunksByDocument).toMatch(/document_id=\?/);
      expect(chunksByDocument).not.toContain("SCAN chunks");
    } finally {
      closeDatabase(db);
    }
  });

  it("caches prepared statements per database with a bounded LRU", () => {
    const dbA = openDatabase(path.join(workDir, "a.sqlite"));
    const dbB = openDatabase(path.join(workDir, "b.sqlite"));
    try {
      const sql = "SELECT ? AS value";
      const first = prepareCached(dbA, sql);
      expect(prepareCached(dbA, sql)).toBe(first);
      expect(first.get(7)).toEqual({ value: 7 });
      expect(prepareCached(dbB, sql)).not.toBe(first);

      let tracked = prepareCached(dbA, "SELECT 0 AS value");
      expect(tracked.get()).toEqual({ value: 0 });
      for (let index = 1; index < 300; index += 1) {
        const statement = prepareCached(dbA, `SELECT ${index} AS value`);
        expect(statement.get()).toEqual({ value: index });
      }
      expect(prepareCached(dbA, "SELECT 0 AS value")).not.toBe(tracked);
      tracked = prepareCached(dbA, "SELECT 0 AS value");
      expect(tracked.get()).toEqual({ value: 0 });
      expect(prepareCached(dbA, "SELECT 0 AS value")).toBe(tracked);
      expect(prepareCached(dbA, sql)).toBe(prepareCached(dbA, sql));
      expect(prepareCached(dbA, "SELECT 299 AS value").get()).toEqual({ value: 299 });
    } finally {
      closeDatabase(dbA);
      closeDatabase(dbB);
    }
  });

  it("closes databases idempotently and keeps Rag close behavior", async () => {
    const db = openDatabase(dbPath);
    expect(db.open).toBe(true);
    closeDatabase(db);
    expect(db.open).toBe(false);
    expect(() => closeDatabase(db)).not.toThrow();

    const dataDir = path.join(workDir, "rag-data");
    const config = {
      dataDir,
      embedding: { endpoint: "http://127.0.0.1:1/v1/embeddings", model: "fake" },
    };
    const parser = new FakeParser();
    const vectorStore = new FakeVectorStore();
    const instance = await Rag.open(config, { parser, vectorStore });
    expect((await instance.status()).state).toBe("empty");
    await instance.close();
    expect(existsSync(path.join(dataDir, ".rag.lock"))).toBe(false);
    const reopened = await Rag.open(config, { parser, vectorStore });
    expect((await reopened.status()).state).toBe("empty");
    await reopened.close();
  });
});
