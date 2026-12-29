import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { AyakaRagError, StorageError } from "../errors.js";
import { errorMessage } from "../logging.js";
import { stableHashWithLength, utcNow } from "../models.js";
import { prepareLexicalText } from "../text/lexical-tokens.js";
import { migrateDatabase } from "./migrations.js";

export type Db = Database.Database;

export const LEXICAL_TABLE_NAME = "chunks_fts_word";
export const LEXICAL_BACKEND = "fts5_word_bm25" as const;
export const LEXICAL_TOKENIZER = "porter unicode61" as const;
export const LEXICAL_BM25_K1 = 1.2;
export const LEXICAL_BM25_B = 0.75;

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      sorted[key] = sortJsonValue(item);
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJsonValue(value)) ?? "null";
}

export function parseJsonColumn<T>(raw: string, label: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new StorageError(`Corrupt JSON in ${label}`, {
      code: "schema_mismatch",
      cause: error,
    });
  }
}

export function sqliteChunkHash(db: Db): string {
  const rows = db
    .prepare("SELECT content_hash FROM chunks ORDER BY document_id, chunk_index")
    .all() as Array<{ content_hash: string }>;
  return stableHashWithLength(64, rows.map((row) => row.content_hash).join("\n"));
}

export function rebuildLexicalProjectionRows(db: Db): number {
  const rows = db
    .prepare(
      `SELECT c.id AS chunk_id,
              c.document_id AS document_id,
              c.text AS text,
              c.section_path AS section_path,
              d.title AS doc_title,
              d.filename AS doc_filename,
              d.source_path AS doc_source_path
       FROM chunks c
       JOIN documents d ON d.id = c.document_id
       ORDER BY c.document_id, c.chunk_index`,
    )
    .all() as Array<{
    chunk_id: string;
    document_id: string;
    text: string;
    section_path: string;
    doc_title: string;
    doc_filename: string;
    doc_source_path: string;
  }>;

  db.prepare(`DELETE FROM ${LEXICAL_TABLE_NAME}`).run();
  const insert = db.prepare(
    `INSERT INTO ${LEXICAL_TABLE_NAME} (chunk_id, document_id, text, section_path, doc_title)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const sectionPath = parseJsonColumn<unknown>(
      row.section_path,
      `chunks.section_path for chunk ${row.chunk_id}`,
    );
    if (!Array.isArray(sectionPath) || sectionPath.some((item) => typeof item !== "string")) {
      throw new StorageError(`Invalid section_path JSON for chunk ${row.chunk_id}`, {
        code: "schema_mismatch",
      });
    }
    const documentContext = [...new Set([row.doc_title, row.doc_filename, row.doc_source_path])]
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
      .join(" ");
    insert.run(
      row.chunk_id,
      row.document_id,
      prepareLexicalText(row.text),
      prepareLexicalText((sectionPath as string[]).join(" > ")),
      prepareLexicalText(documentContext),
    );
  }

  const chunkHash = sqliteChunkHash(db);
  db.prepare(
    `INSERT INTO lexical_projection_meta
       (table_name, backend, tokenizer, k1, b, chunk_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(table_name) DO UPDATE SET
       backend = excluded.backend,
       tokenizer = excluded.tokenizer,
       k1 = excluded.k1,
       b = excluded.b,
       chunk_hash = excluded.chunk_hash,
       updated_at = excluded.updated_at`,
  ).run(
    LEXICAL_TABLE_NAME,
    LEXICAL_BACKEND,
    LEXICAL_TOKENIZER,
    LEXICAL_BM25_K1,
    LEXICAL_BM25_B,
    chunkHash,
    utcNow(),
  );
  return rows.length;
}

export function withTransaction<T>(db: Db, fn: () => T): T {
  try {
    return db.transaction(fn)();
  } catch (error) {
    if (error instanceof AyakaRagError) throw error;
    throw new StorageError(`SQLite transaction failed: ${errorMessage(error)}`, {
      code: "sqlite_error",
      cause: error,
    });
  }
}

export function openDatabase(databasePath: string): Db {
  let db: Db | undefined;
  try {
    if (databasePath !== ":memory:") {
      const directory = path.dirname(databasePath);
      if (directory.length > 0 && directory !== ".") {
        mkdirSync(directory, { recursive: true });
      }
    }
    db = new Database(databasePath);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 30000");
    db.pragma("synchronous = NORMAL");
    migrateDatabase(db);
    return db;
  } catch (error) {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Preserve the original open/schema failure.
      }
    }
    if (error instanceof StorageError) throw error;
    throw new StorageError(
      `Failed to open SQLite database at ${databasePath}: ${errorMessage(error)}`,
      {
        code: "sqlite_error",
        cause: error,
      },
    );
  }
}
