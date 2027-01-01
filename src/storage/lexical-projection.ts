import { utcNow } from "../domain/ids.js";
import { StorageError } from "../errors.js";
import { prepareLexicalText } from "../text/lexical-tokens.js";
import { canonicalChunkHash } from "./digest-state.js";
import { parseJsonColumn } from "./json.js";
import type { Db } from "./sqlite.js";
import { prepareCached } from "./statement-cache.js";

export const LEXICAL_TABLE_NAME = "chunks_fts_word";
export const LEXICAL_BACKEND = "fts5_word_bm25" as const;
export const LEXICAL_TOKENIZER = "porter unicode61" as const;
export const LEXICAL_BM25_K1 = 1.2;
export const LEXICAL_BM25_B = 0.75;

export interface LexicalRowInput {
  chunkId: string;
  documentId: string;
  text: string;
  sectionPath: string;
  docTitle: string;
}

export interface LexicalProjectionMetaInput {
  chunkHash: string;
  chunkCount: number;
}

interface LexicalSourceRow {
  chunk_id: string;
  document_id: string;
  text: string;
  section_path: string;
  doc_title: string;
  doc_filename: string;
  doc_source_path: string;
}

interface PreparedLexicalFields {
  text: string;
  sectionPath: string;
  docTitle: string;
}

function prepareLexicalFields(row: LexicalSourceRow): PreparedLexicalFields {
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
  return {
    text: prepareLexicalText(row.text),
    sectionPath: prepareLexicalText((sectionPath as string[]).join(" > ")),
    docTitle: prepareLexicalText(documentContext),
  };
}

function toLexicalRowInput(row: LexicalSourceRow): LexicalRowInput {
  const prepared = prepareLexicalFields(row);
  return {
    chunkId: row.chunk_id,
    documentId: row.document_id,
    text: prepared.text,
    sectionPath: prepared.sectionPath,
    docTitle: prepared.docTitle,
  };
}

function writeLexicalProjectionMeta(db: Db, input: { chunkHash: string; rowCount: number }): void {
  prepareCached(
    db,
    `INSERT INTO lexical_projection_meta
       (table_name, backend, tokenizer, k1, b, chunk_hash, updated_at, row_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(table_name) DO UPDATE SET
       backend = excluded.backend,
       tokenizer = excluded.tokenizer,
       k1 = excluded.k1,
       b = excluded.b,
       chunk_hash = excluded.chunk_hash,
       updated_at = excluded.updated_at,
       row_count = excluded.row_count`,
  ).run(
    LEXICAL_TABLE_NAME,
    LEXICAL_BACKEND,
    LEXICAL_TOKENIZER,
    LEXICAL_BM25_K1,
    LEXICAL_BM25_B,
    input.chunkHash,
    utcNow(),
    input.rowCount,
  );
}

function readAllLexicalSourceRows(db: Db): LexicalSourceRow[] {
  return prepareCached(
    db,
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
  ).all() as LexicalSourceRow[];
}

function insertLexicalRow(db: Db, rowid: number, row: LexicalRowInput): void {
  prepareCached(
    db,
    `INSERT INTO ${LEXICAL_TABLE_NAME}
       (rowid, chunk_id, document_id, text, section_path, doc_title)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(rowid, row.chunkId, row.documentId, row.text, row.sectionPath, row.docTitle);
  prepareCached(db, "INSERT INTO lexical_projection_rowids (chunk_id, rowid) VALUES (?, ?)").run(
    row.chunkId,
    rowid,
  );
}

export function rebuildLexicalProjectionRows(
  db: Db,
  options?: { chunkHash?: string; keepAbsentMeta?: boolean },
): number {
  const rows = readAllLexicalSourceRows(db);
  const metaExists =
    prepareCached(db, "SELECT 1 AS present FROM lexical_projection_meta WHERE table_name = ?").get(
      LEXICAL_TABLE_NAME,
    ) !== undefined;
  prepareCached(db, `DELETE FROM ${LEXICAL_TABLE_NAME}`).run();
  prepareCached(db, "DELETE FROM lexical_projection_rowids").run();
  let rowid = 0;
  for (const row of rows) {
    rowid += 1;
    insertLexicalRow(db, rowid, toLexicalRowInput(row));
  }
  if (options?.keepAbsentMeta === true && rows.length === 0 && !metaExists) {
    return 0;
  }
  const chunkHash = options?.chunkHash ?? canonicalChunkHash(db);
  writeLexicalProjectionMeta(db, { chunkHash, rowCount: rows.length });
  return rows.length;
}

export function prepareDocumentLexicalRows(db: Db, documentId: string): LexicalRowInput[] {
  const rows = prepareCached(
    db,
    `SELECT c.id AS chunk_id,
            c.document_id AS document_id,
            c.text AS text,
            c.section_path AS section_path,
            d.title AS doc_title,
            d.filename AS doc_filename,
            d.source_path AS doc_source_path
     FROM chunks c
     JOIN documents d ON d.id = c.document_id
     WHERE c.document_id = ?
     ORDER BY c.chunk_index, c.id`,
  ).all(documentId) as LexicalSourceRow[];
  return rows.map(toLexicalRowInput);
}

export function replaceDocumentLexicalRows(
  db: Db,
  documentId: string,
  oldChunkIds: readonly string[],
  newRows: readonly LexicalRowInput[],
  meta: LexicalProjectionMetaInput,
): void {
  const uniqueOldChunkIds = [...new Set(oldChunkIds)];
  const maxRowidRow = prepareCached(
    db,
    "SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM lexical_projection_rowids",
  ).get() as { max_rowid: number };
  if (uniqueOldChunkIds.length > 0) {
    const mapping = prepareCached(
      db,
      `SELECT chunk_id, rowid FROM lexical_projection_rowids
       WHERE chunk_id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(uniqueOldChunkIds)) as Array<{ chunk_id: string; rowid: number }>;
    if (mapping.length > 0) {
      prepareCached(
        db,
        `DELETE FROM ${LEXICAL_TABLE_NAME}
         WHERE rowid IN (SELECT value FROM json_each(?))`,
      ).run(JSON.stringify(mapping.map((row) => row.rowid)));
    }
    if (mapping.length < uniqueOldChunkIds.length) {
      // A damaged/missing rowid mapping cannot locate every old FTS row; fall back to the
      // unindexed chunk_id column only on this slow repair path.
      prepareCached(
        db,
        `DELETE FROM ${LEXICAL_TABLE_NAME}
         WHERE chunk_id IN (SELECT value FROM json_each(?))`,
      ).run(JSON.stringify(uniqueOldChunkIds));
    }
    prepareCached(
      db,
      `DELETE FROM lexical_projection_rowids
       WHERE chunk_id IN (SELECT value FROM json_each(?))`,
    ).run(JSON.stringify(uniqueOldChunkIds));
  }
  let nextRowid = maxRowidRow.max_rowid + 1;
  for (const row of newRows) {
    if (row.documentId !== documentId) {
      throw new StorageError(
        `Lexical row for chunk ${row.chunkId} belongs to document ${row.documentId}, expected ${documentId}`,
        { code: "schema_mismatch" },
      );
    }
    insertLexicalRow(db, nextRowid, row);
    nextRowid += 1;
  }
  writeLexicalProjectionMeta(db, {
    chunkHash: meta.chunkHash,
    rowCount: meta.chunkCount,
  });
}
